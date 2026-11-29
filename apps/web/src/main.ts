import "./site.css";
import type { AppId, Deck, InboxItem } from "../../../shared/contract";
import { MENU, MENU_ICON, pageFor, type PageModel } from "../../glasses/src/display";
import {
  adoptInbox, applyAsk, applyEdit, applyHealth, applySentenceVoice, applyTask, applyVoice, askFailed, backToInbox, beginAsk,
  beginAskLoading, beginTask, beginTaskTranscribing, cancelCountdown, cancelTask, chooseOption,
  clearFlash, clearNotes, collectDrafts, countdownDue, countdownLeft, deckFailed, doubleTap, draftFor, endRecording,
  finishSend, focusedPoint, initialState, isCatchUp, markLoading, markOffline, markSending, moveFocus,
  openDeck, press, receiptDue, recordingFailed, recordingTickDelay,
  sendFailed, setFlash, setInboxFocus, setPersona, shouldAcceptSwipe, showReceipt, startCountdown,
  startMarkSeen, startReview, taskDue, taskFailed, taskHeard, wearChanged,
  RECEIPT_HOLD_MS, TASK_HOLD_MS, type Effect, type SamplePersona, type State,
} from "../../glasses/src/model";
import { applyEdit as editGrammar } from "../../../shared/edit";
import { WebApi } from "./sim/api";
import { LensPainter } from "./scene/display";
import { RingController, type Gesture } from "./sim/gestures";
import { MicRecorder } from "./sim/mic";
import { Hand } from "./pov/hand";
import { destinationFor, renderReceipt, sampleResult, tallyLine, type Sent, type SentReview } from "./pov/receipt";
import { paintLens } from "./pov/lens";
import {
  openSection, resumeReading, reviewReadingPoint, showDecisions, showOutline,
  showSource, startReading, suspendReading, tickReading, toggleReading, type ReadingSuspension,
} from "../../glasses/src/reading-flow";
import { readerPage } from "../../glasses/src/reader";
import {
  acceptLive, allowMessageSend, applyMessageFailure, attachReply, closeMessage, decisionsFor,
  deliveryWords, messageHeard, newReplyId, openLive,
} from "../../glasses/src/thread-flow";
import { LivePoll } from "../../glasses/src/live-poll";
import { confirmationFor } from "../../glasses/src/review-confirmation";
import { iconNode } from "../../glasses/src/iconhtml";
import { ACTIONS, GESTURES, keyAction, type ActionId } from "../../../shared/controls";
import { appTileSvg, iconSvg, isIconId } from "../../../shared/icons";
import type { Hero } from "./scene/hero";

const $ = <T extends HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing element: ${selector}`);
  return node;
};

const el = {
  site: $("#site"),
  hero: $(".hero"),
  heroCanvas: $("#hero-canvas") as HTMLCanvasElement,
  wear: $("#wear-button") as HTMLButtonElement,
  watch: $("#watch-link") as HTMLAnchorElement,
  film: $("#film"),
  filmPlay: $("#film-play") as HTMLButtonElement,
  video: $("#demo-video") as HTMLVideoElement,
  pov: $("#pov"),
  takeOff: $("#take-off") as HTMLButtonElement,
  skipGuide: $("#skip-guide") as HTMLButtonElement,
  guideText: $("#guide-text"),
  lensCanvas: $("#lens-canvas") as HTMLCanvasElement,
  lensDisplay: $("#lens-display"),
  gestureFeedback: $("#gesture-feedback"),
  persona: $("div.persona"),
  typeToggle: $("#type-toggle") as HTMLButtonElement,
  typeForm: $("#type-form") as HTMLFormElement,
  typeInput: $("#type-input") as HTMLTextAreaElement,
  typeStatus: $("#type-status"),
  voiceToggle: $("#voice-toggle") as HTMLButtonElement,
  voiceDisclosure: $("#voice-disclosure"),
  typeCancel: $("#type-cancel") as HTMLButtonElement,
  decideNow: $("#decide-now") as HTMLButtonElement,
  ring: $("#ring") as HTMLButtonElement,
  hand: $("#hand"),
  toast: $("#toast"),
  toastText: $("#toast-text"),
  seeReceipt: $("#see-receipt") as HTMLButtonElement,
  toastClose: $("#toast-close") as HTMLButtonElement,
  holdMenu: $("#hold-menu"),
  povStatus: $("#pov-status"),
  receipt: $("#receipt-dialog") as HTMLDialogElement,
  receiptWhere: $("#receipt-where"),
  receiptTitle: $("#receipt-title"),
  receiptBody: $("#receipt-body"),
  receiptFoot: $("#receipt-foot"),
  receiptClose: $("#receipt-close") as HTMLButtonElement,
};

type Purpose = "note" | "ask" | "task" | "reply" | "steer";

const params = new URLSearchParams(location.search);
const posterMode = params.has("poster");
const painter = new LensPainter(el.lensCanvas);
const hand = new Hand(el.hand);
let recorder = new MicRecorder();
let micReady = false;

let persona: SamplePersona = params.get("persona") === "everyday" ? "everyday" : "developer";
let api = new WebApi(persona);
let state: State = initialState({ demo: false, loading: true, cloud: false });
state = { ...state, persona, legacyReview: false, readingWpm: 180 };

let hero: Hero | null = null;
let povOpen = false;
let flewIn = false;
let guideOn = true;
let inboxLoaded = false;
let sceneSettled = false;
let sendInFlight = false;
let transcribing = false;
let recordToken = 0;
let typePurpose: Purpose = "note";
let menuIndex = 0;
let menuEntries: Array<{ id: number; label: string }> = [];
let lastSpoken = "";
let lastSwipeAt = Number.NEGATIVE_INFINITY;
let lastDoubleAt = 0;
let clockTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let resultTimer: ReturnType<typeof setTimeout> | undefined;
let resizeTimer: ReturnType<typeof setTimeout> | undefined;
let visibilityResume: ReadingSuspension | undefined;
let receiptResume: ReadingSuspension | undefined;
let pausedBy = "";
let gestureTimer: ReturnType<typeof setTimeout> | undefined;
let openEpoch = 0;
let lensSignature = "";
const livePoll = new LivePoll(pollLive, 1_000);
let sent: Sent | null = null;

const tallies = new Map<string, { taps: number; sentences: number }>();
let taskTally = { taps: 0, sentences: 0 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/* ---------------- tallies, toast ---------------- */

function tally(threadId: string | undefined): { taps: number; sentences: number } | null {
  if (!threadId) return null;
  let entry = tallies.get(threadId);
  if (!entry) {
    entry = { taps: 0, sentences: 0 };
    tallies.set(threadId, entry);
  }
  return entry;
}

function currentThreadId(): string | undefined {
  return state.deck?.threadId ?? state.pendingSend?.threadId ?? state.reviewThreadId ?? undefined;
}

function announce(text: string): void {
  el.povStatus.textContent = text;
}

function showToast(): void {
  if (!sent || !povOpen) return;
  const line = tallyLine(sent);
  const verb = sent.kind === "task" ? `Sample task · ${sent.agent}` : `Sample receipt · ${sent.destination}`;
  el.toastText.textContent = line ? `${verb} · ${line}` : verb;
  el.toast.hidden = false;
}

function hideToast(): void {
  el.toast.hidden = true;
}

/* ---------------- guide: one line at a time ---------------- */

function readingStatus(): string {
  if (receiptResume) return "Reading paused while the receipt is open.";
  if (menuOpen() && state.reading) return "Reading paused while the menu is open.";
  if (state.screen === "outline" && state.reading?.outlineUntil == null) {
    return pausedBy || "Reading paused. Tap to start this section.";
  }
  if (state.screen === "reader" && !state.reading?.reader.playing) {
    return pausedBy || "Reading paused. Choose Resume in the ring menu.";
  }
  return "";
}

function guideFor(): string {
  const status = readingStatus();
  if (status) return status;
  if (!guideOn || state.loading) return "";
  if (state.offline) return "The sample is unavailable. Tap to try again.";
  if (!el.typeForm.hidden) return "Check the words, then use them.";
  if (state.transcribing || transcribing) return "Turning that into words…";
  if (state.recordingStartedAt !== null) return micReady ? "Speak, then tap to stop." : "Waiting for the microphone…";
  switch (state.screen) {
    case "inbox": return state.inbox[state.inboxFocus] ? `Tap to open ${state.inbox[state.inboxFocus].title}.` : "No more sample items in this inbox.";
    case "outline": return "Reading starts by itself.";
    case "reader": return readerPage(state.reading!.reader)?.detail === "code"
      ? "Tap to read the code." : "See something to change? Tap.";
    case "source": return "Tap to pick a sentence in the original text.";
    case "sentence": return state.editResult?.error ? "That edit didn’t apply. Tap to try different words."
      : state.notes.length ? "Change saved. Choose Decide now."
      : "Swipe to the sentence, then tap to say the change.";
    case "decision": return state.reading?.reader.atEnd ? "Reading finished. Choose what happens next." : "Choose what happens next.";
    case "countdown": return state.sending ? "Preparing the sample result…" : "Tap to undo before the timer ends.";
    case "live": return state.live?.reply ? "Tap to read the sample agent’s new answer."
      : state.live?.confirmed && state.live.snapshot.state === "working" ? "Tap to give the running agent a new instruction."
      : "Waiting for a sample update.";
    case "message": return "Review your words before continuing.";
    case "receipt": return "Sample complete. Nothing was sent to a real account.";
    case "options": return "Scroll to an answer, then tap.";
    case "task": return state.task?.phase === "confirm" ? "Tap to start the sample task." : "";
    default: return state.deckError ? "Could not open it. Tap to try again."
      : state.deck ? "Tap to open the selected line." : "Opening…";
  }
}

function updateGuide(): void {
  const text = guideFor();
  if (el.guideText.textContent !== text) el.guideText.textContent = text;
  el.skipGuide.textContent = guideOn ? "Skip guide" : "Show guide";
}

/* ---------------- painting ---------------- */

function render(): void {
  const page = pageFor(state, Date.now());
  el.seeReceipt.disabled = state.screen === "countdown" || state.sending;
  if (state.screen === "message" && state.message?.stage === "voice" && !state.transcribing) {
    const intent = state.message.input.intent === "steer" ? "Steer" : "Reply";
    const listening = state.recordingStartedAt !== null;
    page.subtitle = `${intent} · ${listening ? "Microphone" : "Type instead"}`;
    page.body = [{ text: listening ? "Speak now, then tap to stop." : "Use the sample words or write your own.", brightness: 4 }];
    if (!listening) page.footer = "";
  }
  painter.draw(page);
  hero?.setDisplay();
  const signature = JSON.stringify(page);
  if (signature !== lensSignature) {
    lensSignature = signature;
    paintLens(el.lensDisplay, page);
  }
  updateType();
  updateGuide();
  // Announce meaningful transitions, not each page, tick or second of a run.
  const selected = state.screen === "sentence" ? state.reading?.selected?.quote : undefined;
  const live = state.screen === "live" ? state.live : null;
  const status = [
    state.screen === "reader" ? "Reading" : state.screen === "inbox" ? "Sample inbox"
      : state.screen === "decision" ? "Decide what happens next" : state.screen === "sentence" ? "Sentence selected"
      : state.screen === "countdown" ? "Sample action in five seconds. Tap to undo" : page.title,
    state.screen === "outline" ? state.reading?.outlineUntil != null ? "Outline. Reading starts by itself" : "Outline. Choose a section" : "",
    state.screen === "inbox" ? state.inbox[state.inboxFocus]?.title : "",
    state.screen === "decision" ? decisionsFor(state)[state.decisionFocus]?.label : "",
    selected, readingStatus(),
    live?.reply ? "New sample reply" : live?.notice ?? (live?.confirmed && live.snapshot.state === "working" ? "Sample agent working" : ""),
    state.flash?.text, state.editResult?.error,
    !el.typeForm.hidden ? "Type instead" : state.recordingStartedAt !== null ? micReady ? "Microphone recording" : "Opening microphone" : "",
    state.screen === "sentence" && state.notes.length && !state.pendingEdit ? `${state.notes.length} change saved. Decide now is available` : "",
  ].filter(Boolean).join(". ");
  if (status && lastSpoken !== status && povOpen) {
    lastSpoken = status;
    announce(status);
  }
  livePoll.setKey(povOpen && !document.hidden && live && !live.reply ? live.snapshot.threadId : null);
  scheduleClock();
}

function scheduleClock(): void {
  clearTimeout(clockTimer);
  if (!povOpen || document.hidden) return;
  const now = Date.now();
  const view = state.reading;
  const due = state.screen === "outline" ? view?.outlineUntil : state.screen === "reader" ? view?.reader.nextAt : null;
  if (due != null && !menuOpen()) {
    const controls = view?.controlsUntil ?? 0;
    clockTimer = setTimeout(() => {
      if (!povOpen || document.hidden || menuOpen()) return;
      state = state.screen === "outline" ? openSection(state, Date.now(), true) : tickReading(state, Date.now());
      render();
    }, Math.max(20, (controls > now ? Math.min(due, controls) : due) - now));
    return;
  }
  if (state.recordingStartedAt !== null) {
    const delay = recordingTickDelay(now, state.recordingStartedAt);
    if (delay <= 0) {
      void stopRecording();
      return;
    }
    clockTimer = setTimeout(render, Math.max(80, delay));
    return;
  }
  if (state.screen === "countdown" && state.countdownStartedAt !== null) {
    if (countdownDue(state, now)) {
      if (!state.sending) void (state.message ? sendThreadMessage() : sendReview());
      else clockTimer = setTimeout(render, 250);
      return;
    }
    clockTimer = setTimeout(render, Math.max(60, 1_000 - ((now - state.countdownStartedAt) % 1_000) + 30));
    return;
  }
  if (state.screen === "task" && state.task?.phase === "started" && state.task.startedAt !== undefined) {
    if (taskDue(state, now)) {
      finishTask();
      return;
    }
    clockTimer = setTimeout(finishTask, state.task.startedAt + TASK_HOLD_MS - now);
    return;
  }
  if (state.screen === "receipt" && state.receiptAt !== null) {
    if (receiptDue(state, now)) {
      finishSent();
      return;
    }
    clockTimer = setTimeout(finishSent, Math.max(40, state.receiptAt + RECEIPT_HOLD_MS - now));
    return;
  }
  if (state.flash) {
    if (state.flash.until <= now) {
      state = clearFlash(state);
      render();
      return;
    }
    clockTimer = setTimeout(render, state.flash.until - now);
  }
}

/* ---------------- inbox + navigation ---------------- */

async function loadInbox(showLoading: boolean): Promise<void> {
  const source = api;
  try {
    if (showLoading) {
      state = markLoading(state);
      render();
    }
    const [inbox, health] = await Promise.all([source.inbox(), source.health()]);
    if (source !== api) return;
    state = adoptInbox(state, inbox.items, { demo: false, offline: false, status: inbox.status ?? null });
    state = applyHealth(state, health);
  } catch {
    if (source !== api) return;
    state = markOffline(state, "Sample unavailable. Tap to retry.");
  }
  render();
}

async function openThreadItem(item: InboxItem, reply?: Deck): Promise<void> {
  if (sendInFlight) return;
  const source = api;
  const request = ++openEpoch;
  pausedBy = "";
  closeMenu();
  if (!reply) hideToast();
  if (item.kind === "working" && !reply) {
    state = openLive(state, item);
    render();
    return;
  }
  // A finished run may still have a working row in the old inbox.
  if (reply) state = { ...state, inbox: state.inbox.map(row => row.threadId === item.threadId
    ? { ...row, kind: "review", runId: undefined, startedAt: undefined, attention: reply.attention }
    : row) };
  state = startReview(state, item);
  render();
  const current = () => source === api && request === openEpoch && state.loadingThreadId === item.threadId;
  try {
    const deck = reply ?? await source.deck(item.threadId);
    const draft = await source.getReview(item.threadId);
    if (!current()) return;
    const reading = item.kind !== "catch-up" && (item.attention !== "question" || !!reply);
    state = openDeck(collectDrafts({ ...state, legacyReview: !reading }, deck, draft), deck, !reading);
    if (reading) state = startReading(state, true, document.hidden ? undefined : Date.now(), !reply);
    render();
  } catch {
    if (!current()) return;
    state = deckFailed(state, "Could not open the sample. Tap to retry.", Date.now());
    render();
  }
}

function threadRow(threadId: string): InboxItem {
  return state.inbox.find(row => row.threadId === threadId) ?? {
    threadId, title: state.live?.snapshot.title ?? state.deck?.title ?? "Sample thread", app: "t3",
    project: "", attention: "report", summary: "", updatedAt: new Date().toISOString(),
    deckReady: true, pointCount: 0, draftNotes: 0,
  };
}

async function pollLive(threadId: string, signal: AbortSignal): Promise<void> {
  const source = api;
  try {
    const snapshot = await source.live(threadId);
    if (signal.aborted) return;
    state = acceptLive(state, snapshot);
    const view = state.live;
    if (view && newReplyId(view) && !view.reply) {
      const deck = await source.deck(threadId);
      if (!signal.aborted) {
        state = attachReply(state, deck);
        if (sent?.kind === "review" && sent.threadId === threadId) {
          sent.reply = state.live?.reply?.sourceText?.replace(/^#{1,6} +/gm, "");
          if (el.receipt.open) renderCard();
        }
      }
    }
    if (!signal.aborted) render();
  } catch {
    if (signal.aborted || !state.live) return;
    state = { ...state, live: { ...state.live, error: "Sample update unavailable" } };
    render();
  }
}

async function retryDeck(): Promise<void> {
  const threadId = state.reviewThreadId;
  const item = state.inbox.find((entry) => entry.threadId === threadId);
  if (item) await openThreadItem(item);
}

function persistSoon(): void {
  const draft = draftFor(state, Date.now());
  if (!draft) return;
  clearTimeout(saveTimer);
  const source = api;
  saveTimer = setTimeout(() => {
    void source.putReview(draft).catch(() => undefined);
  }, 200);
}

/* ---------------- gestures ---------------- */

function flashGesture(gesture: Gesture, action: string): void {
  const name = GESTURES[gesture === "up" || gesture === "down" ? "swipe" : gesture].name;
  el.gestureFeedback.textContent = `${name} · ${action}`;
  clearTimeout(gestureTimer);
  gestureTimer = setTimeout(() => { el.gestureFeedback.textContent = ""; }, 2_500);
  hand.play(gesture);
}

async function handleGesture(gesture: Gesture): Promise<void> {
  if (!povOpen || document.hidden || el.receipt.open || sendInFlight) return;
  if (!el.typeForm.hidden) {
    if (gesture === "double") {
      flashGesture(gesture, ACTIONS.cancel.name);
      cancelType();
    }
    return;
  }
  if (menuOpen()) {
    const action = gesture === "tap" ? menuEntries[menuIndex]?.label : gesture === "up" || gesture === "down" ? "Move in menu" : ACTIONS.close.name;
    flashGesture(gesture, action ?? "No menu choice");
    menuGesture(gesture);
    return;
  }
  if (gesture === "hold") {
    flashGesture(gesture, openMenu() ? ACTIONS.menu.name : "No menu here");
    return;
  }
  const before = state;
  const page = pageFor(before, Date.now());
  const context = {
    up: "swipe", down: "swipe", tap: "tap", double: "double",
  } as const;
  const cue = page.cues?.find(entry => entry.gesture === context[gesture]);
  if (gesture === "up" || gesture === "down") {
    const now = performance.now();
    if (!shouldAcceptSwipe(now, lastSwipeAt)) return;
    lastSwipeAt = now;
    state = moveFocus(state, gesture === "up" ? -1 : 1);
    if (before.screen === "reader" || before.screen === "outline") {
      pausedBy = before.screen === "reader" ? "Reading paused after a manual page turn. Resume in the menu."
        : "Reading paused while you choose a section. Tap to start.";
    }
    const action: ActionId = before.screen === "sentence" ? "sentence"
      : before.screen === "reader" || before.screen === "source" ? "page"
      : before.screen === "outline" ? "section" : before.screen === "inbox" ? "items" : "options";
    const changed = before.screen === "sentence" ? state.reading?.selected !== before.reading?.selected
      : before.screen === "inbox" ? state.inboxFocus !== before.inboxFocus
      : before.screen === "decision" ? state.decisionFocus !== before.decisionFocus
      : before.screen === "outline" ? state.reading?.outlineFocus !== before.reading?.outlineFocus
      : before.screen === "reader" || before.screen === "source"
        ? state.screen !== before.screen || state.reading?.reader.pageIndex !== before.reading?.reader.pageIndex
        : state !== before;
    flashGesture(gesture, changed ? ACTIONS[action].name : "No move here");
    if (before.notes !== state.notes || before.seen !== state.seen) persistSoon();
    render();
    return;
  }
  if (gesture === "double") {
    const now = performance.now();
    if (now - lastDoubleAt < 340) return;
    lastDoubleAt = now;
  } else if (state.screen === "task") {
    taskTally.taps += 1;
  } else {
    const entry = tally(state.screen === "inbox" ? state.inbox[state.inboxFocus]?.threadId : currentThreadId());
    if (entry) entry.taps += 1;
  }
  const action = gesture === "tap" && before.screen === "decision" ? decisionsFor(before)[before.decisionFocus]?.label
    : cue ? ACTIONS[cue.action].name
    : gesture === "double" ? ACTIONS.back.name
    : before.screen === "reader" ? ACTIONS.pick.name : before.screen === "inbox" ? ACTIONS.open.name : undefined;
  pausedBy = "";
  await dispatch(gesture, action);
}

async function dispatch(kind: "tap" | "double", action?: string): Promise<void> {
  const before = state;
  const result = kind === "tap" ? press(state, Date.now()) : doubleTap(state);
  state = result.state;
  const outcome = result.effect?.type === "record-start" ? "Type instead"
    : result.effect?.type === "record-stop" ? ACTIONS.stop.name
    : before.screen === "countdown" && state.screen !== "countdown" ? ACTIONS.undo.name
    : before.screen === "reader" && state.screen === "source" ? ACTIONS.code.name
    : before.screen === "reader" && state.screen === "sentence" ? ACTIONS.pick.name
    : before.screen === "reader" && state.screen === "reader" ? "No selectable sentence on this page"
    : state === before && !result.effect ? "No action here" : action ?? (kind === "tap" ? ACTIONS.select.name : ACTIONS.back.name);
  flashGesture(kind, outcome);
  if (before.screen === "reader" && state.screen === "reader" && !state.reading?.reader.playing) {
    pausedBy = "No sentence on this page. Resume in the menu.";
  }
  if ((before.transcribing || transcribing) && kind === "double" && before.screen !== state.screen) {
    recordToken++;
    recorder.cancel();
    transcribing = false;
  }
  if (
    before.recordingStartedAt !== null && state.recordingStartedAt === null
    && result.effect?.type !== "record-stop"
  ) {
    recordToken++;
    recorder.cancel();
  }
  if (before.notes !== state.notes || before.seen !== state.seen) persistSoon();
  render();
  if (result.effect) await runEffect(result.effect);
  if (before.screen === "receipt" && state.screen === "inbox") showToast();
  if (before.screen !== "inbox" && state.screen === "inbox") await loadInbox(false);
}

async function runEffect(effect: Effect): Promise<void> {
  switch (effect.type) {
    case "exit":
      await takeOff();
      break;
    case "open": {
      const item = state.inbox[effect.index];
      if (item) await openThreadItem(item);
      break;
    }
    case "send":
      await sendReview();
      break;
    case "read-reply":
      await openThreadItem(threadRow(effect.deck.threadId), effect.deck);
      break;
    case "record-start":
      await offerType();
      break;
    case "record-stop":
      await stopRecording();
      break;
    case "retry":
      await loadInbox(false);
      break;
    case "retry-deck":
      await retryDeck();
      break;
    case "mark-seen":
      await markSeen();
      break;
    case "task-start":
      await startTask();
      break;
    case "record-discard":
      recorder.cancel();
      break;
    case "wear-refresh":
      await loadInbox(true);
      break;
    case "preview":
      break;
  }
}

/* ---------------- voice + typing ---------------- */

function purposeNow(): Purpose {
  const intent = state.message?.input.intent;
  if (intent === "reply" || intent === "steer") return intent;
  if (state.task?.phase === "recording" || state.task?.phase === "transcribing") return "task";
  if (state.asking || state.askLoading) return "ask";
  return "note";
}

async function offerType(): Promise<void> {
  const purpose = purposeNow();
  state = endRecording(state);
  await openType(purpose);
}

async function startRecording(): Promise<void> {
  if (el.typeForm.hidden || !povOpen || document.hidden) return;
  const purpose = typePurpose;
  closeType();
  const token = ++recordToken;
  const active = new MicRecorder();
  recorder = active;
  micReady = false;
  active.prime();
  active.onAutoStop = () => {
    if (token === recordToken && state.recordingStartedAt !== null) void stopRecording();
  };
  state = { ...state, recordingStartedAt: Date.now(), flash: null };
  el.ring.focus({ preventScroll: true });
  render();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      active.start(),
      new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error("mic timeout")), 12_000); }),
    ]);
    if (token !== recordToken) return;
    micReady = true;
    render();
  } catch {
    active.cancel();
    if (token !== recordToken || state.recordingStartedAt === null) return;
    state = endRecording(state);
    await openType(purpose, "Microphone unavailable. Type instead.");
  } finally {
    clearTimeout(timeout);
  }
}

/** Stop listening and move the model on to "turning it into words". */
function endListening(purpose: Purpose): void {
  if (purpose === "task") state = beginTaskTranscribing(state);
  else if (purpose === "ask") state = beginAskLoading(endRecording(state));
  else if (state.screen === "sentence" || state.screen === "message") {
    state = { ...endRecording(state), transcribing: true };
  } else state = endRecording(state);
}

async function stopRecording(): Promise<void> {
  if (state.recordingStartedAt === null) return;
  const purpose = purposeNow();
  const token = ++recordToken;
  if (!micReady) {
    recorder.cancel();
    state = endRecording(state);
    await openType(purpose, "No recording yet. Type instead.");
    return;
  }
  micReady = false;
  endListening(purpose);
  transcribing = true;
  if (purpose === "note") state = setFlash(state, "Working...", Date.now(), 60_000);
  render();
  try {
    const pcm = await recorder.stop();
    if (token !== recordToken || !povOpen || document.hidden) return;
    const result = await api.voice(pcm);
    if (token !== recordToken) return;
    transcribing = false;
    await takeWords(purpose, result.text, result.verdict);
  } catch {
    if (token !== recordToken) return;
    transcribing = false;
    state = { ...state, transcribing: false };
    voiceFailed(purpose);
  }
}

function voiceFailed(purpose: Purpose): void {
  const message = "Couldn't hear that. Type it instead.";
  if (purpose === "task") state = taskFailed(state, message);
  else if (purpose === "ask") state = askFailed(state, message, Date.now());
  else state = setFlash(state, message, Date.now(), 5_000);
  render();
  void openType(purpose, "Couldn't transcribe that. Type it and it goes the same way.");
}

/** The words are in (spoken or typed): same path either way. */
async function takeWords(purpose: Purpose, text: string, verdict?: "object" | "note"): Promise<void> {
  if (purpose === "task") {
    if (state.task?.phase !== "transcribing") return;
    state = taskHeard(state, text, Date.now());
    taskTally.sentences += 1;
    closeType();
    render();
    return;
  }
  const threadId = state.deck?.threadId;
  if (purpose === "ask") {
    await answerQuestion(threadId, text);
    return;
  }
  const beforeNotes = state.notes;
  if (state.screen === "message") {
    state = messageHeard(state, text, Date.now());
  } else if (state.screen === "sentence") {
    state = applySentenceVoice(state, text, Date.now());
  } else if (state.screen === "options") {
    const point = focusedPoint(state);
    const index = point?.options?.findIndex((option) => option === text) ?? -1;
    state = index >= 0 ? chooseOption(state, index, Date.now()) : applyVoice({ ...state, screen: "review" }, text, Date.now(), verdict);
  } else {
    state = applyVoice(state, text, Date.now(), verdict);
  }
  if (state.notes !== beforeNotes) {
    const entry = tally(threadId);
    if (entry) entry.sentences += 1;
  }
  closeType();
  if (!state.pendingEdit) persistSoon();
  render();
  if (state.pendingEdit) await applyPendingEdit();
}

async function answerQuestion(threadId: string | undefined, question: string): Promise<void> {
  if (!state.askLoading || !threadId || state.deck?.threadId !== threadId) return;
  try {
    const result = await api.ask(threadId, question);
    if (!state.askLoading) return;
    state = applyAsk(state, question, result);
  } catch {
    if (!state.askLoading) return;
    state = askFailed(state, "Ask failed. Try again.", Date.now());
  }
  closeType();
  render();
}

async function applyPendingEdit(): Promise<void> {
  const pending = state.pendingEdit;
  const draft = draftFor(state, Date.now());
  if (!pending || !draft) return;
  clearTimeout(saveTimer);
  const source = api;
  try {
    await source.putReview(draft);
    const result = await source.edit(pending.threadId, pending.pointId, pending.text, pending.anchor);
    if (state.pendingEdit !== pending || source !== api) return;
    state = applyEdit(state, result);
  } catch {
    if (state.pendingEdit !== pending || source !== api) return;
    state = applyEdit(state, { ok: false, pointId: pending.pointId, before: "", error: "Couldn't change this line" });
  }
  persistSoon();
  render();
}

/**
 * A spoken correction the shared edit grammar can actually apply to this sentence. The sample's own
 * suggestion is used when it works; otherwise one is made from the line and the evidence behind it
 * ("5%" in the draft, "3%" in your notes -> "3%, not 5%").
 */
function workingEdit(quote: string, why: string | undefined, suggestion: string): string {
  if (editGrammar(quote, suggestion).ok) return suggestion;
  const figure = /\$?\d[\d,.]*(?:%|k|m)?/gi;
  const have: string[] = quote.match(figure) ?? [];
  const want: string[] = (why ?? "").match(figure) ?? [];
  const wanted = want.find((value) => !have.includes(value));
  const wrong = have.find((value) => !want.includes(value));
  if (wanted && wrong) {
    const attempt = `${wanted}, not ${wrong}`;
    if (editGrammar(quote, attempt).ok) return attempt;
  }
  return suggestion;
}

function typeContext(): Purpose | null {
  if (transcribing || state.transcribing || state.pendingEdit || state.sending) return null;
  if (state.recordingStartedAt !== null) return purposeNow();
  if (state.screen === "message" && state.message?.stage === "voice") return purposeNow();
  if (state.screen === "sentence" && state.reading?.selected && !state.staleReview) return "note";
  if (state.screen === "task" && (state.task?.phase === "error" || state.task?.phase === "recording")) return "task";
  if ((state.screen === "review" || state.screen === "options") && state.deck && !state.askLoading) {
    return focusedPoint(state) ? "note" : null;
  }
  return null;
}

function updateType(): void {
  const can = typeContext() !== null;
  if (!can && !el.typeForm.hidden) closeType();
  const open = !el.typeForm.hidden;
  el.typeToggle.hidden = !can || open;
  el.voiceToggle.hidden = !open || !can;
  el.voiceDisclosure.hidden = !open || !can;
  el.decideNow.hidden = state.screen !== "sentence" || !state.notes.length || !can || open || state.recordingStartedAt !== null;
}

async function openType(purpose: Purpose, status = ""): Promise<void> {
  const wasRecording = state.recordingStartedAt !== null;
  if (wasRecording) {
    recordToken++;
    recorder.cancel();
    micReady = false;
    state = endRecording(state);
  }
  const token = ++recordToken;
  typePurpose = purpose;
  el.typeForm.hidden = false;
  el.typeStatus.textContent = status;
  const threadId = state.deck?.threadId;
  const sentence = state.screen === "sentence" ? state.reading?.selected : undefined;
  const point = sentence ? state.deck?.points.find(row => row.id === sentence.pointId) : focusedPoint(state);
  const pointId = sentence?.pointId ?? point?.id;
  el.typeInput.placeholder = purpose === "ask" ? "Ask about this…" : purpose === "task" ? "What should I start?"
    : purpose === "note" ? "Say what to change…" : `Type your ${purpose === "steer" ? "instruction" : "reply"}…`;
  el.typeInput.focus();
  render();
  try {
    const suggestion = await api.suggest(threadId ? { threadId, pointId } : undefined, purpose);
    if (token !== recordToken || el.typeForm.hidden) return;
    const quote = sentence?.quote ?? point?.quote;
    el.typeInput.value = purpose === "note" && state.reviewApp === "gmail" && quote
      ? workingEdit(quote, point?.why, suggestion) : suggestion;
    el.typeInput.select();
  } catch {
    if (token === recordToken) el.typeInput.value = "";
  }
}

function closeType(): void {
  if (el.typeForm.hidden) return;
  el.typeForm.hidden = true;
  el.typeStatus.textContent = "";
  el.typeInput.value = "";
}

function cancelType(): void {
  recordToken++;
  closeType();
  if (state.message?.stage === "voice") state = closeMessage(state);
  else if (state.task?.phase === "recording") state = cancelTask(state);
  else if (state.asking) state = askFailed(endRecording(state), "Question canceled.", Date.now());
  render();
  el.ring.focus({ preventScroll: true });
}

async function submitTyped(raw: string): Promise<void> {
  const text = raw.trim();
  if (!text || el.typeForm.hidden) {
    el.typeStatus.textContent = "Type a few words first.";
    return;
  }
  const purpose = typePurpose;
  recordToken++;
  recorder.cancel();
  if (purpose === "task" && state.task?.phase === "error") state = beginTask(cancelTask(state), Date.now());
  if (purpose === "ask" && !state.asking && !state.askLoading) state = beginAsk(state, Date.now());
  endListening(purpose);
  transcribing = false;
  closeType();
  el.ring.focus({ preventScroll: true });
  await takeWords(purpose, text);
}

/* ---------------- send, mark seen, new task ---------------- */

function snapshotReview(threadId: string): SentReview {
  const item = state.inbox.find(entry => entry.threadId === threadId);
  const deck = state.deck?.threadId === threadId ? state.deck : null;
  const app: AppId = item?.app ?? state.pendingSend?.app ?? state.reviewApp ?? "t3";
  const notes = state.notes.map(note => ({
    quote: note.quote ?? deck?.points.find(entry => entry.id === note.pointId)?.quote ?? "",
    text: note.text ?? note.option ?? "",
    after: note.after,
    verdict: note.verdict,
  }));
  const entry = tallies.get(threadId);
  return {
    kind: "review", threadId, app,
    title: item?.title ?? deck?.title ?? "Sample review",
    destination: destinationFor(app, deck?.recipient),
    notes, taps: entry?.taps ?? 0, sentences: entry?.sentences ?? 0,
  };
}

async function sendReview(): Promise<void> {
  const threadId = state.deck?.threadId ?? state.pendingSend?.threadId;
  if (!threadId || sendInFlight || state.sending || document.hidden) return;
  const review = snapshotReview(threadId);
  const deck = state.deck;
  const isDecision = state.decisionSend;
  const baseline = deck?.sourceMessageId;
  clearTimeout(saveTimer);
  sendInFlight = true;
  state = markSending(state);
  render();
  try {
    const draft = draftFor(state, Date.now());
    const saved = draft ? await api.putReview(draft) : null;
    const confirmation = deck && draft && saved
      ? confirmationFor(deck, draft, saved.revision, review.app === "gmail") : undefined;
    if (deck && !confirmation) throw new Error("Review not confirmed");
    const result = await api.send(threadId);
    if (!result.ok) throw new Error("Sample send failed");
    sent = review;
    if (review.app === "t3" && result.delivered === "sample") {
      const drafts = { ...state.drafts };
      delete drafts[threadId];
      state = openLive({ ...state, drafts, notes: [], decisionSend: false }, threadRow(threadId), "Sample: changes sent", baseline);
      showToast();
    } else {
      state = showReceipt(state, !isDecision && review.app === "t3"
        ? { ...result, receipt: { lines: [{ app: "t3", ok: true, text: "Sample review complete." }] } } : result, Date.now());
    }
  } catch {
    state = sendFailed(state, "Could not finish this sample. Try again.", Date.now());
  } finally {
    sendInFlight = false;
    render();
  }
}

async function sendThreadMessage(): Promise<void> {
  const message = state.message;
  const now = Date.now();
  if (!message || sendInFlight || state.sending || document.hidden) return;
  if (!allowMessageSend(state, now)) {
    state = setFlash(cancelCountdown(state), "Nothing sent. Check the selected version.", now);
    render();
    return;
  }
  sendInFlight = true;
  state = markSending(state);
  render();
  try {
    const result = await api.message(message.threadId, message.input);
    if (!result.ok || !result.mode) {
      state = applyMessageFailure(state, result, Date.now());
    } else {
      const baseline = state.live?.baseline ?? state.live?.snapshot.latestMessageId ?? state.deck?.sourceMessageId;
      state = openLive(state, threadRow(message.threadId), deliveryWords(result, message.input.intent), baseline);
    }
  } catch {
    state = applyMessageFailure(state, { ok: false, threadId: message.threadId }, Date.now());
  } finally {
    sendInFlight = false;
    render();
  }
}

function finishSent(): void {
  if (state.screen !== "receipt") return;
  clearTimeout(saveTimer);
  state = finishSend(state);
  render();
  void loadInbox(true);
  showToast();
}

async function markSeen(threadId = state.deck?.threadId ?? state.pendingSend?.threadId): Promise<void> {
  if (!threadId || sendInFlight) return;
  sendInFlight = true;
  try {
    const result = await api.send(threadId);
    if (!result.ok) {
      state = sendFailed({ ...state, pendingSend: null }, "Couldn't mark seen. Try again.", Date.now());
    } else {
      state = setFlash(finishSend(state), "Marked seen", Date.now(), 2_500);
      void loadInbox(true);
    }
  } catch {
    state = sendFailed({ ...state, pendingSend: null }, "Couldn't mark seen. Try again.", Date.now());
  } finally {
    sendInFlight = false;
  }
  render();
}

async function startTask(): Promise<void> {
  const text = state.task?.text;
  if (!text) return;
  try {
    const result = await api.task(text);
    if (state.task?.phase !== "starting") return;
    state = applyTask(state, result, Date.now());
    if (result.ok) {
      const task: Sent = {
        kind: "task",
        destination: "your agents",
        request: text,
        agent: result.agent ?? "Agent",
        taps: taskTally.taps,
        sentences: Math.max(1, taskTally.sentences),
      };
      sent = task;
      clearTimeout(resultTimer);
      resultTimer = setTimeout(() => {
        if (sent !== task) return;
        task.result = sampleResult(text);
        if (el.receipt.open) renderCard();
        announce("The agent finished.");
      }, 4_200);
    }
  } catch {
    state = taskFailed(state, "Couldn't start it. Try again.");
  }
  render();
}

function finishTask(): void {
  if (state.screen !== "task" || state.task?.phase !== "started") return;
  state = cancelTask(state);
  taskTally = { taps: 0, sentences: 0 };
  render();
  void loadInbox(true);
  showToast();
}

/* ---------------- hold menu ---------------- */

const HIDDEN_MENU = new Set<number>([2, MENU.everyday, MENU.developer, MENU.mixed]);
const READER_MENU = new Set<number>([MENU.readDecide, MENU.readAuto, MENU.readOutline, MENU.readSource, MENU.readInbox]);

function menuOpen(): boolean {
  return !el.holdMenu.hidden;
}

function paintMenu(): void {
  el.holdMenu.replaceChildren();
  menuEntries.forEach((entry, index) => {
    const button = document.createElement("button");
    button.type = "button";
    const icon = MENU_ICON[entry.id];
    if (icon) button.append(iconNode(icon, 16));
    button.append(document.createTextNode(entry.label));
    button.setAttribute("aria-current", String(index === menuIndex));
    button.classList.toggle("is-on", index === menuIndex);
    button.addEventListener("click", () => {
      closeMenu();
      el.ring.focus({ preventScroll: true });
      void handleMenu(entry.id);
    });
    el.holdMenu.append(button);
  });
}

let menuResume: ReadingSuspension | undefined;

function openMenu(): boolean {
  if (state.recordingStartedAt !== null || state.transcribing || state.pendingEdit || state.screen === "countdown") return false;
  const page = pageFor(state, Date.now());
  menuEntries = page.menu.filter(item => !HIDDEN_MENU.has(item.id) &&
    item.id !== MENU.agree && (!state.reading || READER_MENU.has(item.id) || item.id >= MENU.readPoint));
  if (!menuEntries.length) return false;
  const pause = suspendReading(state, Date.now());
  menuResume = pause.resume;
  state = pause.state;
  menuIndex = 0;
  paintMenu();
  el.holdMenu.hidden = false;
  el.holdMenu.querySelector("button")?.focus({ preventScroll: true });
  render();
  announce(`Menu: ${menuEntries.map(entry => entry.label).join(", ")}`);
  return true;
}

function closeMenu(resume = false): void {
  if (!menuOpen()) return;
  el.holdMenu.hidden = true;
  if (resume) state = resumeReading(state, menuResume, Date.now());
  menuResume = undefined;
}

function menuGesture(gesture: Gesture): void {
  if (gesture === "up" || gesture === "down") {
    const focusInside = el.holdMenu.contains(document.activeElement);
    menuIndex = Math.max(0, Math.min(menuEntries.length - 1, menuIndex + (gesture === "down" ? 1 : -1)));
    paintMenu();
    if (focusInside) el.holdMenu.querySelector<HTMLButtonElement>(".is-on")?.focus({ preventScroll: true });
    return;
  }
  if (gesture === "tap") {
    const entry = menuEntries[menuIndex];
    closeMenu();
    el.ring.focus({ preventScroll: true });
    if (entry) void handleMenu(entry.id);
    return;
  }
  closeMenu(true);
  el.ring.focus({ preventScroll: true });
  render();
}

async function handleMenu(id: number): Promise<void> {
  const now = Date.now();
  if (state.reading && (["reader", "outline", "source", "sentence", "decision"].includes(state.screen))) {
    pausedBy = "";
    if (id === MENU.readDecide) state = showDecisions(state);
    else if (id === MENU.readOutline) state = showOutline(state);
    else if (id === MENU.readSource) state = showSource(state);
    else if (id === MENU.readAuto) state = toggleReading(state, now);
    else if (id === MENU.readInbox) {
      state = backToInbox(state);
      await loadInbox(false);
    } else if (id >= MENU.readPoint && id < MENU.readPoint + 100) state = reviewReadingPoint(state, id - MENU.readPoint);
    render();
    return;
  }
  if (state.screen === "inbox") {
    const item = state.inbox[state.inboxFocus];
    if (id === MENU.reset) {
      resetSession();
      state = { ...setPersona(state, persona), legacyReview: false };
      await api.resetSample();
      await loadInbox(false);
      render();
    } else if (id === MENU.refresh) {
      await loadInbox(false);
    } else if (id === MENU.markSeen && item?.kind === "catch-up") {
      state = startMarkSeen(state, item);
      render();
      await markSeen(item.threadId);
    } else if (id === MENU.newTask) {
      taskTally = { taps: 0, sentences: 0 };
      state = beginTask(state, now);
      if (state.screen !== "task") return;
      render();
      await offerType();
    }
    return;
  }
  if (isCatchUp(state)) {
    if (id === MENU.markSeen && state.deck && !state.sending) {
      state = { ...state, sending: true };
      render();
      await markSeen();
    }
    return;
  }
  switch (id) {
    case MENU.refresh:
      await retryDeck();
      break;
    case 1:
      if (state.screen === "countdown") state = cancelCountdown(state);
      else if (state.deck) state = startCountdown(state, now);
      render();
      break;
    case 3: {
      const before = state;
      state = clearNotes(state, now);
      if (before.notes !== state.notes) persistSoon();
      render();
      break;
    }
    case MENU.ask:
      if (state.screen !== "review" || !state.deck || state.recordingStartedAt !== null) break;
      state = beginAsk(state, now);
      render();
      await offerType();
      break;
  }
}

/* ---------------- persona, reset ---------------- */

function resetSession(): void {
  openEpoch++;
  visibilityResume = undefined;
  livePoll.setKey(null);
  pausedBy = "";
  ringController.reset();
  clearTimeout(gestureTimer);
  el.gestureFeedback.textContent = "";
  clearTimeout(clockTimer);
  clearTimeout(saveTimer);
  clearTimeout(resultTimer);
  recordToken++;
  recorder.cancel();
  transcribing = false;
  closeType();
  closeMenu();
  hideToast();
  if (el.receipt.open) el.receipt.close();
  tallies.clear();
  taskTally = { taps: 0, sentences: 0 };
  sent = null;
  lastSwipeAt = Number.NEGATIVE_INFINITY;
  lastDoubleAt = 0;
  lastSpoken = "";
}

async function choosePersona(next: SamplePersona): Promise<void> {
  if (next === persona || sendInFlight) return;
  persona = next;
  resetSession();
  api = new WebApi(next);
  state = { ...setPersona(state, next), worn: state.worn, workspace: "sample", legacyReview: false };
  for (const button of el.persona.querySelectorAll<HTMLButtonElement>("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.persona === next));
  }
  render();
  await loadInbox(false);
  state = { ...state, welcome: true };
  render();
  announce(`${next === "developer" ? "Developer" : "Everyday"} inbox`);
}

/* ---------------- receipt card ---------------- */

function renderCard(): void {
  if (!sent) return;
  renderReceipt(
    { where: el.receiptWhere, title: el.receiptTitle, body: el.receiptBody, foot: el.receiptFoot },
    sent,
  );
}

function openReceipt(): void {
  if (!sent || el.receipt.open || state.screen === "countdown" || state.sending) return;
  const paused = suspendReading(state, Date.now());
  state = paused.state;
  receiptResume = paused.resume;
  renderCard();
  el.receipt.showModal();
  el.receiptClose.focus();
  render();
}

/* ---------------- hero + through the glasses ---------------- */

function webglAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    return gl !== null;
  } catch {
    return false;
  }
}

function lowPower(): boolean {
  const device = navigator as Navigator & { deviceMemory?: number };
  return (device.hardwareConcurrency ?? 8) <= 2 || (device.deviceMemory ?? 8) <= 2;
}

function markReady(): void {
  if (!inboxLoaded || !sceneSettled) return;
  (window as Window & { __pinpointReady?: boolean }).__pinpointReady = true;
}

function loadHero(): void {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced || lowPower() || !webglAvailable()) {
    sceneSettled = true;
    markReady();
    return;
  }
  const start = () => {
    void import("./scene/hero")
      .then(({ createHero }) =>
        createHero({
          canvas: el.heroCanvas,
          display: el.lensCanvas,
          still: posterMode,
          onReady: () => {
            sceneSettled = true;
            el.hero.classList.add("is-live");
            // Once the live scene has faded in, the still behind it is not needed any more.
            window.setTimeout(() => el.hero.classList.add("is-settled"), 1_400);
            markReady();
          },
        }))
      .then((instance) => {
        hero = instance;
        instance.setDisplay();
        if (povOpen) instance.pause();
      })
      .catch(() => {
        sceneSettled = true;
        markReady();
      });
  };
  const idle = window as Window & { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number };
  if (typeof idle.requestIdleCallback === "function") idle.requestIdleCallback(start, { timeout: 1_400 });
  else setTimeout(start, 900);
}

/** The wear sensor, as the browser sees it: the same event the glasses app reacts to. */
async function applyWear(worn: boolean): Promise<void> {
  api.simulateWear(worn);
  const result = wearChanged(state, worn);
  state = result.state;
  render();
  if (result.effect) await runEffect(result.effect);
}

async function putOn(): Promise<void> {
  if (povOpen) return;
  povOpen = true;
  closeType();
  hideToast();
  closeMenu();
  guideOn = true;
  const fly = matchMedia("(prefers-reduced-motion: reduce)").matches ? undefined : hero?.flyIn();
  if (fly) {
    await Promise.race([fly.catch(() => undefined), sleep(1_150)]);
    flewIn = true;
  } else {
    await sleep(200);
  }
  el.pov.hidden = false;
  el.pov.setAttribute("aria-hidden", "false");
  document.body.classList.add("is-pov");
  el.site.inert = true;
  hero?.pause();
  render();
  el.ring.focus({ preventScroll: true });
  await applyWear(true);
}

async function takeOff(): Promise<void> {
  if (!povOpen) return;
  if (sendInFlight) return;
  openEpoch++;
  recordToken++;
  recorder.cancel();
  transcribing = false;
  state = backToInbox(state);
  visibilityResume = undefined;
  pausedBy = "";
  ringController.reset();
  clearTimeout(gestureTimer);
  el.gestureFeedback.textContent = "";
  closeType();
  closeMenu();
  hideToast();
  if (el.receipt.open) el.receipt.close();
  povOpen = false;
  await applyWear(false);
  el.pov.hidden = true;
  el.pov.setAttribute("aria-hidden", "true");
  document.body.classList.remove("is-pov");
  el.site.inert = false;
  el.wear.focus({ preventScroll: true });
  hero?.resume();
  if (flewIn) {
    await hero?.flyOut();
    flewIn = false;
  }
}

/* ---------------- setup ---------------- */

function captureRingTap(): () => void {
  // A pointer tap waits briefly to distinguish it from a double-tap. Do
  // not aim the first tap at the *next* page (or action) during that wait.
  const before = state;
  const session = openEpoch;
  const menu = menuOpen();
  return () => {
    if (openEpoch !== session || menuOpen() !== menu || state.deck !== before.deck ||
      state.live?.snapshot.runId !== before.live?.snapshot.runId || state.live?.reply !== before.live?.reply) return;
    if (before.screen === "reader" && before.reading?.reader.playing && state.reading &&
      ((state.screen === "reader" && state.reading.reader.playing) || (state.screen === "decision" && state.reading.reader.atEnd)) &&
      before.reading.reader.document === state.reading.reader.document) {
      state = { ...state, screen: "reader", reading: { ...state.reading, reader: before.reading.reader } };
    } else if (state.screen !== before.screen || state.inboxFocus !== before.inboxFocus ||
      state.decisionFocus !== before.decisionFocus || state.reading?.selected !== before.reading?.selected) return;
    void handleGesture("tap");
  };
}

const ringController = new RingController(
  el.ring, gesture => void handleGesture(gesture), () => state.screen === "countdown", captureRingTap,
);
for (const button of el.pov.querySelectorAll<HTMLButtonElement>("[data-ring]")) {
  button.addEventListener("click", () => void handleGesture(button.dataset.ring as Gesture));
}

el.wear.addEventListener("click", () => void putOn());
el.takeOff.addEventListener("click", () => void takeOff());
el.skipGuide.addEventListener("click", () => {
  guideOn = !guideOn;
  updateGuide();
  announce(guideOn ? "Guide on" : "Guide off");
});
for (const button of el.persona.querySelectorAll<HTMLButtonElement>("button")) {
  button.addEventListener("click", () => {
    void choosePersona(button.dataset.persona as SamplePersona);
  });
}
for (const trigger of document.querySelectorAll<HTMLElement>("[data-try]")) {
  trigger.addEventListener("click", async () => {
    const wanted = trigger.dataset.try as SamplePersona;
    if (wanted !== persona) await choosePersona(wanted);
    await putOn();
  });
}
el.typeToggle.addEventListener("click", () => {
  const purpose = typeContext();
  if (purpose) void openType(purpose);
});
el.typeCancel.addEventListener("click", cancelType);
el.voiceToggle.addEventListener("click", () => void startRecording());
el.decideNow.addEventListener("click", () => {
  state = showDecisions(state);
  el.ring.focus({ preventScroll: true });
  render();
});
el.typeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitTyped(el.typeInput.value);
});
el.toastClose.addEventListener("click", () => {
  hideToast();
  el.ring.focus({ preventScroll: true });
});
el.seeReceipt.addEventListener("click", openReceipt);
el.receiptClose.addEventListener("click", () => el.receipt.close());
el.receipt.addEventListener("close", () => {
  // Back to the ring, so Enter and the arrow keys keep driving the glasses.
  state = resumeReading(state, receiptResume, Date.now());
  receiptResume = undefined;
  if (povOpen) {
    el.ring.focus({ preventScroll: true });
    render();
  }
});

function playFilm(): void {
  void el.video.play()
    .then(() => {
      el.film.classList.add("is-playing");
      el.video.controls = true;
    })
    .catch(() => undefined);
}
el.filmPlay.addEventListener("click", playFilm);
el.video.addEventListener("play", () => {
  el.film.classList.add("is-playing");
  el.video.controls = true;
});
el.video.addEventListener("ended", () => {
  el.film.classList.remove("is-playing");
  el.video.controls = false;
});
el.watch.addEventListener("click", (event) => {
  event.preventDefault();
  el.film.scrollIntoView({ behavior: "smooth", block: "center" });
  window.setTimeout(playFilm, 450);
});

document.addEventListener("click", (event) => {
  if (!menuOpen()) return;
  const target = event.target as Node;
  if (el.holdMenu.contains(target) || el.ring.closest(".ring-area")?.contains(target)) return;
  closeMenu(true);
  render();
});

window.addEventListener("keydown", (event) => {
  if (!povOpen || el.receipt.open || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
  const target = event.target as HTMLElement | null;
  if (!el.typeForm.hidden) {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelType();
    }
    return;
  }
  if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
  // Enter belongs to a focused button or link; the other ring keys work from anywhere.
  if (event.key === "Enter" && target?.closest("button, a") && !target.closest("#ring")) return;
  const mapped = keyAction(event.key);
  if (!mapped) return;
  event.preventDefault();
  if (mapped.kind === "shortcut") {
    // e agrees, c starts a task, / asks: the same entries the hold menu offers, only when this screen has them.
    const id = { agree: MENU.agree, ask: MENU.ask, newTask: MENU.newTask, refresh: MENU.refresh }[mapped.shortcut];
    const offered = pageFor(state, Date.now()).menu.filter((entry) => !HIDDEN_MENU.has(entry.id));
    if (id !== MENU.agree && offered.some((entry) => entry.id === id)) void handleMenu(id);
    return;
  }
  void handleGesture(mapped.gesture);
});

/** Static icons in the page: `<span class="ico" data-icon="tap">` and service tiles `<span data-app="gmail">`. */
function hydrateIcons(): void {
  document.querySelectorAll<HTMLElement>("[data-app]").forEach((node) => {
    node.innerHTML = appTileSvg(node.dataset.app as AppId, Number(node.dataset.size) || 22);
  });
  document.querySelectorAll<HTMLElement>("[data-icon]").forEach((node) => {
    const id = node.dataset.icon ?? "";
    if (isIconId(id)) node.innerHTML = iconSvg(id, Number(node.dataset.size) || 18);
  });
}
hydrateIcons();

// The panel's drawn type size depends on its rendered width, so redraw when a
// rotated phone (or a resized desktop window) changes the layout.
window.addEventListener("resize", () => {
  if (!povOpen) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => render(), 120);
});

document.addEventListener("visibilitychange", () => {
  if (!povOpen) return;
  if (document.hidden) {
    if (state.screen === "countdown" && !state.sending) {
      state = setFlash(cancelCountdown(state), "Tab was hidden. Nothing was sent.", Date.now(), 5_000);
    }
    const suspended = suspendReading(state, Date.now());
    state = suspended.state;
    visibilityResume = suspended.resume;
    if (visibilityResume) pausedBy = "Reading paused while the tab is hidden.";
    if (state.recordingStartedAt !== null || transcribing || state.transcribing) {
      recordToken++;
      recorder.cancel();
      micReady = false;
      transcribing = false;
      state = recordingFailed({ ...state, transcribing: false }, "Recording stopped when you left the tab.", Date.now());
    }
  } else {
    state = resumeReading(state, visibilityResume, Date.now());
    visibilityResume = undefined;
    pausedBy = "";
  }
  render();
});

if (posterMode) {
  document.body.classList.add("is-poster");
  document.documentElement.classList.add("is-poster");
}

render();
void loadInbox(false).then(() => {
  inboxLoaded = true;
  markReady();
});
if (document.fonts) void document.fonts.ready.then(() => render());
loadHero();
