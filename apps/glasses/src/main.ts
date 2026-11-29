import { forgetPendingReview, keepPendingReview, pendingReviews, PENDING_STORAGE_FAILED } from "./pending-review";
import { reserveWriteAcrossScreens, sameWrite, settleWriteAcrossScreens, writeRecords, WRITE_STORAGE_FAILED, type WriteRecord } from "./write-journal";
import { confirmationFor, gmailRecipientLines, ReviewRevisions, ReviewCheckError, REVIEW_PROBLEM, sameReviewNotes, verifyReviewSave, waitForReviewSave, type ReviewCheckCode, SAVE_WAIT } from "./review-confirmation";
import { readGmailSendLock } from "./gmail-send-lock";
import { isSourceChanged, knownSendError, SEND_TEXT, staleReviewNotice, unconfirmedNotice, writeFailure, isUncertainWriteCode } from "./send-errors";
import { sameSource } from "./versions";
import { readNoteHistory, storeNoteHistory } from "./note-history";
import { startReading, pauseReading, tickReading, openSection, reviewReadingPoint, showOutline, resumeReading, suspendReading, type ReadingSuspension, showDecisions, showSource, toggleReading } from "./reading-flow";
import { readerLinks, type ReaderLink } from "./reader-markdown";
import { readerPage } from "./reader";
import { LivePoll } from "./live-poll";
import { acceptLive, allowMessageSend, applyMessageFailure, attachReply, closeMessage, deliveryWords, messageHeard, messageNetworkFailure, newReplyId, openLive } from "./thread-flow";
import "./style.css";
import type { AppId, Deck, InboxItem, ReviewDraft, ReviewSendInput, ThreadAttention } from "../../../shared/contract";
import {
  ApiFailure, APP_VERSION, DEVICE_BUILD, HttpPinpointApi, formatPairCode, isNetworkFailure,
  normalizePairCode, pairingStatusText, SERVER_IS_CLOUD, SERVER_URL,
  type PinpointApi,
} from "./api";
import { MockPinpointApi } from "./mock";
import {
  adoptInbox, applyAsk, applyEdit, applyHealth, applySentenceVoice, applyTask, applyVoice, askFailed, backToInbox, collectDrafts, beginAsk,
  beginAskLoading, beginTask, beginTaskTranscribing, canAgreeFromInbox, cancelCountdown, cancelTask, clearFlash, clearNotes,
  countdownDue, deckFailed, doubleTap, draftFor, endRecording, finishSend, focusedPoint, initialState,
  isCatchUp, markLoading, markOffline, markSending, mergeDeck, moveFocus, openDeck, press,
  receiptDue, recordingFailed, recordingOnSurface, recordingTickDelay, resetWorkspace, remember, reviewChanged, reviewSendUnconfirmed, routineGroupFocused,
  sendFailed, setFlash, setInboxFocus, setPersona, shouldAcceptSwipe, showReceipt, startCountdown,
  startMarkSeen, startReview, taskDue, taskFailed, taskHeard, RECEIPT_HOLD_MS,
  TASK_HOLD_MS, wearChanged, type Effect, type SamplePersona, type State,
} from "./model";
import { MENU, MENU_ICON, inboxSummaryOf, pageFor, personaForMenu, type PageModel } from "./display";
import { newDeviceId, getDeskToken, getIconsPreference, getReadingPace, getSamplePersona, setDeskToken, setIconsPreference, setReadingPace, setSamplePersona } from "./device";
import { ACTIONS, keyAction, SHORTCUT_LEGEND } from "../../../shared/controls";
import { APP_COLOR, APP_NAME, iconSvg, isIconId, type IconId } from "../../../shared/icons";
import { appTileNode, gesturesNode, iconNode, leadNode, projectNode } from "./iconhtml";
import { rasterizeImage } from "./iconpaint";
import { connectionIcon, inboxItemVisual } from "./visual";
import { connectEven } from "./even";
import type { Input } from "./events";
import { PcmRecorder, SilenceGate } from "./voice";

const params = new URLSearchParams(location.search);
const forceMock = params.get("mock") === "1";
const legacyReview = import.meta.env.DEV && params.get("legacy") === "1";
// Only explicit offline sample data can take the simulator's canned voice path.
const threadSample = forceMock && !legacyReview && params.get("workday") !== "1";
const bootedAt = Date.now();

// ?mock=1 is the website's offline demo; add &sample=1 to also get the sample-only menu entries.
let api: PinpointApi = new MockPinpointApi({ extended: forceMock, sample: params.get("sample") === "1", workday: params.get("workday") === "1", threadFlow: threadSample });
let state = { ...initialState({ demo: forceMock, loading: true, cloud: SERVER_IS_CLOUD }), legacyReview } as State;
const recorder = new PcmRecorder();
const silence = new SilenceGate();
let hardware: Awaited<ReturnType<typeof connectEven>> | undefined;
let clockTimer: ReturnType<typeof setTimeout> | undefined;
let tapTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let lastMenuAt = 0;
/** The menu overlay closing reports a foreground change up to this long after the choice. */
const MENU_SURFACE_GRACE_MS = 1_500;
let lastDoubleAt = 0;
let lastUndoAt = Number.NEGATIVE_INFINITY;
let lastSwipeAt = Number.NEGATIVE_INFINITY;
let lastForegroundRefresh = 0;
let sendInFlight = false;
// A reservation belonging to this tab is not an uncertainty to show until
// its result is known. Other tabs do see it, and cannot reserve the same write.
const ownWrites = new Set<string>();
// The native framebuffer can be visible while its companion WebView isn't
// (including the official simulator). A subsequent visibility event still pauses.
let nativeOverlay = false;
let pageBecameHidden = false;
let visibilityResume: ReadingSuspension | undefined;
let sampleVoiceTimer: ReturnType<typeof setTimeout> | undefined;
let voiceEpoch = 0;
let voiceInFlight = 0;
let openEpoch = 0;
let savedWrites = Promise.resolve();
let scheduledSave: (() => void) | undefined;
const reviewRevisions = new ReviewRevisions();
let pendingReviewId: string | undefined;
let preparingReview = false;
let reviewSurfaceEpoch = 0;
type ReviewConfirmation = {
  deck: Deck;
  recipient?: string;
  draft: ReviewDraft;
  input: ReviewSendInput;
  notes: State["notes"];
  seen: State["seen"];
  started: number;
  requestKey: string;
  epoch: number;
  surfaceEpoch: number;
};
let confirmedReview: ReviewConfirmation | undefined;
let journalScope: string | null = null;
const livePoll = new LivePoll(pollLive);
const surfaceVisible = () => !pairInFlight && !unpairInFlight && !nativeOverlay && !pageBecameHidden && (hardware || document.visibilityState !== "hidden") && state.worn !== false && el.menu.hidden;
let workspaceEpoch = 0;
let inboxInFlight: number | undefined;
let resetInFlight = false;
let pairInFlight = false;
let unpairInFlight = false;
let deskMessage = "";
let samplePoll = 0;
/** A cold live deck can take ~45 s; give it 70 s before offering retry. */
const DECK_WAIT_MS = 70_000;
const SAMPLE_POLL_MS = 2_000;
const SAMPLE_POLL_ATTEMPTS = 7;

const el = {
  head: document.getElementById("glasses-head")!,
  list: document.getElementById("glasses-list")!,
  rows: document.getElementById("glasses-rows")!,
  pane: document.getElementById("glasses-pane")!,
  footer: document.getElementById("glasses-footer")!,
  badge: document.getElementById("mode-badge")!,
  host: document.getElementById("host-status")!,
  note: document.getElementById("panel-note")!,
  menu: document.getElementById("menu-panel")!,
  menuItems: document.getElementById("menu-items")!,
  up: document.querySelector<HTMLButtonElement>("#btn-up")!,
  down: document.querySelector<HTMLButtonElement>("#btn-down")!,
  tap: document.querySelector<HTMLButtonElement>("#btn-tap")!,
  double: document.querySelector<HTMLButtonElement>("#btn-double")!,
  menuButton: document.querySelector<HTMLButtonElement>("#btn-menu")!,
  wear: document.querySelector<HTMLButtonElement>("#btn-wear")!,
  modeLink: document.querySelector<HTMLAnchorElement>("#mode-link")!,
  conn: document.getElementById("conn-icon")!,
  sources: document.getElementById("sources")!,
  projects: document.getElementById("projects")!,
  projectsCard: document.getElementById("projects-card")!,
  keys: document.getElementById("keys")!,
  resetLabel: document.getElementById("reset-label")!,
  iconsButton: document.querySelector<HTMLButtonElement>("#btn-icons")!,
  iconsLabel: document.getElementById("icons-label")!,
  phoneStatus: document.getElementById("phone-status")!,
  sourceLinks: document.querySelector<HTMLDetailsElement>("#source-links")!,
  sourceLinkList: document.getElementById("source-link-list")!,
  phoneServer: document.getElementById("phone-server")!,
  phoneVersion: document.getElementById("phone-version")!,
  statusDot: document.getElementById("status-dot")!,
  resetSample: document.querySelector<HTMLButtonElement>("#btn-reset-sample")!,
  retry: document.querySelector<HTMLButtonElement>("#btn-retry")!,
  resetNote: document.getElementById("reset-note")!,
  deskStatus: document.getElementById("desk-status")!,
  deskForm: document.querySelector<HTMLFormElement>("#desk-form")!,
  deskCode: document.querySelector<HTMLInputElement>("#desk-code")!,
  pairDesk: document.querySelector<HTMLButtonElement>("#btn-pair-desk")!,
  unpairDesk: document.querySelector<HTMLButtonElement>("#btn-unpair-desk")!,
  deskNote: document.getElementById("desk-note")!,
};

/** The caption inside an icon button; the icon stays. */
const word = (button: HTMLElement): HTMLElement => button.querySelector<HTMLElement>(".btn-word") ?? button;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function setText(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

/** The page as shown now: the inbox hold menu also carries the icons switch when there is a glasses host. */
function livePage(): PageModel {
  const page = pageFor(state, Date.now());
  if (page.kind !== "inbox" || !hardware) return page;
  const label = hardware.iconsOn() ? "Words only" : "Show icons";
  return { ...page, menu: [...page.menu, { id: MENU.icons, label }] };
}

let previousSampleTrace = "";
function simulatorTrace() {
  if (!import.meta.env.DEV || !threadSample || params.get("simcheck") !== "1") return;
  const reading = state.reading?.reader;
  const page = reading && readerPage(reading);
  const row = state.inbox[state.inboxFocus];
  const detail = page?.detail ?? "-";
  const position = reading ? `${reading.pageIndex + 1}/${reading.document.pages.length}` : "-";
  const trace = `screen=${state.screen} anchor=${state.reading?.selected ? state.reading.selected.start + "-" + state.reading.selected.end : "-"} page=${position} detail=${detail} focus=${state.screen === "inbox" ? row?.threadId ?? "-" : "-"} notes=${state.notes.length} voice=${state.recordingStartedAt !== null} reply=${Boolean(state.live?.reply)} confirmed=${Boolean(state.live?.confirmed)} message=${state.message?.stage ?? "-"} playing=${Boolean(reading?.playing)} visible=${surfaceVisible()} overlay=${nativeOverlay} hidden=${pageBecameHidden} worn=${state.worn} footer=${pageFor(state, Date.now()).cues?.length ?? 0} editError=${Boolean(state.editResult?.error)}`;
  if (trace === previousSampleTrace) return;
  previousSampleTrace = trace;
  console.info("[pinpoint simulator] " + trace);
}

let historyLocation: { threadId: string; key: string } | null = null;
let savedHistory: State["olderDrafts"] | null = null;

async function historyKey(threadId: string): Promise<string | null> {
  let scope = state.demo ? `mock:${state.persona}` : SERVER_IS_CLOUD ? "cloud-sample" : "local-desk";
  if (SERVER_IS_CLOUD && !state.demo) {
    const token = await getDeskToken();
    if (token) {
      try {
        const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
        scope = "desk:" + Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
      } catch { return null; }
    }
  }
  return `pinpoint.note-history:${scope}:${threadId}`;
}

function persistOlderNotes() {
  if (state.olderDrafts === savedHistory || !state.reviewThreadId) return;
  const threadId = state.reviewThreadId;
  const entries = state.olderDrafts[threadId];
  if (!entries?.length) return;
  if (historyLocation?.threadId === threadId && storeNoteHistory(historyLocation.key, entries)) {
    savedHistory = state.olderDrafts;
  } else {
    // Guard the single remote copy until the older notes are safely retained.
    state = { ...state, draftCheckFailed: true };
  }
}

function writeIssue(error: unknown) {
  return error instanceof ApiFailure ? { code: error.responseCode, error: error.responseError } : {};
}

function messageRecord(message: NonNullable<State["message"]>): WriteRecord {
  return { kind: "message", requestKey: message.requestKey, threadId: message.threadId,
    input: { ...message.input }, text: message.input.text };
}

function syncWriteJournal() {
  const records = writeRecords(journalScope).filter(entry => !ownWrites.has(entry.requestKey)).reverse();
  const deck = state.deck;
  const threadId = state.live?.snapshot.threadId ?? deck?.threadId;
  if (deck && !state.sending) {
    const displayed = draftFor(state, 0)!;
    const reviewLocks = records.filter((record): record is Extract<WriteRecord, { kind: "review" }> =>
      record.kind === "review" && record.threadId === deck.threadId && sameSource(deck, record.draft));
    const exact = reviewLocks.find(record => sameReviewNotes(displayed.notes, record.draft.notes));
    // If an unclear send made the provider remove its draft, keep the words for
    // checking. Never substitute them for different notes visible on this deck.
    const lock = exact ?? (!displayed.notes.length && !state.pendingReview ? reviewLocks[0] : undefined);
    state = { ...state, uncertainReview: lock?.draft };
    if (lock && !exact) state = remember({ ...state, notes: lock.draft.notes, seen: lock.draft.seen });
  } else if (!deck) state = { ...state, uncertainReview: undefined };
  const relevant = records.find(entry => entry.kind === "message" && entry.threadId === threadId &&
    (entry.input.intent !== "approve" || (deck && entry.input.expectedSourceVersion === deck.sourceVersion)));
  const task = records.find(entry => entry.kind === "task");
  const approval = records.some(entry => entry.kind === "message" && entry.threadId === threadId &&
    entry.input.intent === "approve" && entry.input.expectedSourceVersion === deck?.sourceVersion);
  const remembered = state.screen === "inbox" ? task : relevant;
  const outboundNotice = remembered ? remembered.notice ?? unconfirmedNotice(state.screen === "inbox" ? null : "t3") : undefined;
  state = { ...state, uncertainApproval: approval, outboundNotice, outboundWords: remembered?.text };
  if (!state.sending && state.message?.stage !== "voice" && state.message?.stage !== "error" && state.message) {
    const locked = records.find(entry => sameWrite(entry, messageRecord(state.message!)));
    if (locked) {
      state = messageNetworkFailure(state);
      if (locked.notice) state = { ...state, message: { ...state.message!, error: locked.notice } };
    }
  }
  if (state.task?.phase === "confirm") {
    const locked = records.find(entry => sameWrite(entry, { kind: "task", requestKey: "", text: state.task?.text }));
    if (locked) state = taskFailed({ ...state, task: { ...state.task, phase: "starting" } }, locked.notice ?? unconfirmedNotice(), true);
  }
}

function render() {
  syncWriteJournal();
  if (state.screen !== "countdown" || state.message) confirmedReview = undefined;
  else if (state.deck && !state.sending) {
    if (!confirmedReview) {
      prepareReviewCountdown();
      return;
    }
    if (!validConfirmation(confirmedReview)) {
      state = sendFailed(state, "Review changed. Nothing sent.", Date.now());
      confirmedReview = undefined;
    }
  }
  if (state.flash && state.flash.until <= Date.now()) state = clearFlash(state);
  persistOlderNotes();
  const page = livePage();
  simulatorTrace();
  renderBrowser(page);
  void hardware?.render(page);
  updateButtons(page);
  updateMode();
  updatePhone();
  updateDesk();
  scheduleClock();
  livePoll.setKey(state.screen === "live" && surfaceVisible() && !state.live?.reply
    ? state.live?.snapshot.threadId ?? null : null);
}

function el_(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The glasses preview: the service and project icons, a state icon beside each word, and every word. */
function renderBrowser(page: PageModel) {
  const visual = page.visual;
  setText(el.badge, state.demo ? "Demo data" : state.cloud ? "Pinpoint Cloud" : "Live server");

  el.pane.closest<HTMLElement>(".glasses")?.setAttribute("data-screen", page.kind);
  el.head.replaceChildren();
  if (visual) {
    const titles = el_("span", "titles");
    titles.append(el_("b", "", visual.title));
    if (visual.subtitle) titles.append(el_("i", "", visual.subtitle));
    el.head.append(leadNode(visual.lead), titles);
  } else {
    setText(el.head, page.subtitle ? `${page.title}\n${page.subtitle}` : page.title);
  }
  setText(el.pane, page.pane ?? page.message ?? "");
  if (page.body?.length) {
    el.pane.replaceChildren(...page.body.map(line => {
      const node = el_("div", "reader-line", line.text);
      node.dataset.brightness = String(line.brightness);
      if (line.selected) {
        node.classList.add("highlight");
        node.setAttribute("aria-current", "true");
      }
      return node;
    }));
  }

  el.footer.replaceChildren();
  if (visual && visual.gestures.length > 0) el.footer.append(gesturesNode(visual.gestures));
  else el.footer.append(document.createTextNode(visual?.footerText ?? page.footer));

  const hasList = Boolean(page.list);
  el.list.hidden = !hasList;
  el.list.replaceChildren();
  if (page.list) {
    state.inbox.forEach((item, index) => {
      const info = inboxItemVisual(item);
      const row = document.createElement("li");
      row.className = index === state.inboxFocus ? "selected" : "";
      row.setAttribute("aria-label", `${item.title}, ${item.summary}`);
      row.append(leadNode(info.lead), el_("span", "title", item.title), el_("span", "label", inboxSummaryOf(item, Date.now())));
      row.addEventListener("click", () => {
        state = setInboxFocus(state, index);
        handleInput({ kind: "tap", listIndex: index });
      });
      el.list.append(row);
    });
  }

  el.rows.hidden = page.rows.length === 0 && !(visual && visual.rows.length > 0 && page.kind === "review");
  el.rows.replaceChildren();
  const rows = page.kind === "review" && visual
    ? visual.rows
    : page.rows.map((row) => ({ text: row.text, title: row.text, label: undefined, brightness: row.brightness, cue: undefined }));
  rows.forEach((row) => {
    const node = document.createElement("div");
    node.className = "row";
    node.dataset.brightness = String(row.brightness);
    const cue = el_("span", "cue");
    if (row.cue) cue.append(iconNode(row.cue.icon, 18, row.cue.tone));
    const focused = row.text.startsWith("> ");
    node.append(cue, el_("span", "text", `${focused ? "> " : ""}${row.title}`));
    if (row.label) node.append(el_("span", "label", row.label));
    el.rows.append(node);
  });
  el.pane.hidden = !(page.pane ?? page.message ?? page.body?.length);
}

function updateButtons(page: PageModel) {
  const record = state.recordingStartedAt !== null;
  const sendRow = state.screen === "review" && state.deck !== null && state.focus >= state.deck.points.length;
  const ask = state.ask;
  const catchUp = isCatchUp(state);
  const catchLine = catchUp ? state.deck?.points[state.focus] : undefined;
  setText(word(el.tap), state.screen === "inbox"
    ? "Open"
    : state.screen === "task"
      ? state.task?.phase === "confirm"
        ? "Start"
        : state.task?.phase === "recording"
          ? "Stop"
          : state.task?.phase === "error" ? "Retry" : state.task?.phase === "started" ? "Inbox" : "Wait"
    : state.screen === "options"
      ? "Choose"
      : state.screen === "countdown"
        ? "Undo"
        : state.screen === "receipt"
          ? "Inbox"
          : state.screen === "preview"
            ? state.sent || state.sending
              ? "Wait"
              : state.preview || state.previewLoading ? "Back" : "Retry"
            : state.screen === "review" && state.deck === null
              ? "Retry"
              : record
                ? "Stop"
                : state.askLoading
                  ? "Wait"
                  : catchUp
                  ? catchLine ? (catchLine.threadRef ? "Open" : "Read") : "Mark seen"
                  : ask
                    ? ask.pointId ? "Go to line" : "Close"
                    : routineGroupFocused(state)
                      ? "Expand"
                      : sendRow ? "Send" : focusedPoint(state)?.kind === "question" ? "Options" : "Talk");
  setText(word(el.double), state.screen === "countdown"
    ? "Undo"
    : state.screen === "receipt"
      ? "Inbox"
      : state.screen === "options"
        ? "List"
        : state.screen === "preview" && state.preview
          ? "Send"
          : state.screen === "inbox" ? "Exit" : "Back");
  if (["outline", "reader", "source", "sentence", "decision", "message", "live", "older-notes"].includes(state.screen) || state.message) {
    const gestures = page.visual?.gestures ?? [];
    for (const [gesture, button] of [["tap", el.tap], ["double", el.double]] as const) {
      const item = gestures.find(cue => cue.gesture === gesture);
      setText(word(button), item ? ACTIONS[item.action].name : "Wait");
    }
  }
  setText(word(el.menuButton), "Hold menu");
  setText(word(el.wear), state.worn === false ? "Put on" : "Take off");
  el.wear.hidden = DEVICE_BUILD;
  el.up.disabled = ifInboxEmpty();
  el.down.disabled = ifInboxEmpty();
  el.note.textContent = state.demo
    ? "Demo data runs entirely in this browser. Use ?mock=1 to force it."
    : `${state.cloud ? "Cloud" : "Local"} mode: posting to ${SERVER_URL}`;
  el.modeLink.textContent = state.demo ? "Try the live server" : "Force demo data";
  el.modeLink.href = state.demo ? location.pathname : `${location.pathname}?mock=1`;
}

let linkDeck: Deck | null = null;
let linkEntries: ReaderLink[] = [];
function renderLinkTargets() {
  if (!el.sourceLinks.open || el.sourceLinks.hidden) {
    el.sourceLinkList.replaceChildren();
    return;
  }
  el.sourceLinkList.replaceChildren(...linkEntries.flatMap(({ label, target }) => {
    const labelNode = el_("dt", "", label);
    const destination = el_("dd", "");
    let url: URL | undefined;
    try { url = new URL(target); } catch { /* not a web URL */ }
    if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      const link = document.createElement("a");
      link.textContent = target;
      link.href = url.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      destination.append(link);
    } else {
      // A local path is copyable, but never navigated from the phone or printed on the glasses.
      destination.textContent = target;
    }
    return [labelNode, destination];
  }));
}

el.sourceLinks.addEventListener("toggle", renderLinkTargets);
function updateSourceLinks() {
  const deck = state.reading?.full ? state.deck : null;
  if (deck === linkDeck) return;
  linkDeck = deck;
  linkEntries = deck?.sourceText ? readerLinks(deck.sourceText) : [];
  el.sourceLinks.open = false;
  el.sourceLinks.hidden = linkEntries.length === 0;
  renderLinkTargets();
}

function updatePhone() {
  updateSourceLinks();
  const cloud = state.cloud;
  const serverName = cloud ? "Pinpoint Cloud" : "Local server";
  const workspace = state.workspace === "sample"
    ? "Sample workspace"
    : state.workspace === "desk"
      ? state.desk?.name ? `Desk: ${state.desk.name}` : "Desk workspace"
      : null;
  const deskOffline = state.desk && !state.desk.online;
  const status = state.demo
    ? "Demo data · offline preview"
    : [
        serverName,
        workspace,
        deskOffline ? "computer offline" : state.offline ? "offline" : state.loading ? "connecting..." : "online",
      ]
      .filter(Boolean)
      .join(" · ");
  setText(el.phoneStatus, status);
  el.statusDot.dataset.state = state.demo
    ? "demo"
    : state.offline
      ? "offline"
      : state.loading
        ? "connecting"
        : "online";
  setText(
    el.phoneServer,
    state.serverVersion
      ? `Server version ${state.serverVersion}`
      : state.offline
        ? "Server not reachable"
        : "Server version unknown",
  );
  setText(el.phoneVersion, `App ${APP_VERSION}`);
  const sample = state.workspace === "sample";
  el.resetSample.disabled = !sample || resetInFlight || state.sending;
  setText(el.resetLabel, resetInFlight ? "Resetting..." : "Reset sample workspace");
  el.resetNote.hidden = sample;
  el.conn.replaceChildren(iconNode(connectionIcon(state), 22, undefined, status));
  // The switch only exists where there are glasses to draw on. Words are always the fallback.
  const icons = hardware?.iconsOn() ?? false;
  el.iconsButton.hidden = !hardware;
  el.iconsButton.setAttribute("aria-pressed", String(icons));
  setText(el.iconsLabel, icons ? "Words only" : "Show icons");
  updateSources();
}

/** Service tiles: the service's own app icon, its name, how many items are waiting, how many need you. */
const SOURCE_TILES: AppId[] = ["t3", "gmail", "notion"];

function waitingWords(count: number, need: number): string {
  return need > 0 ? `${need} ${need === 1 ? "needs" : "need"} you` : `${count} waiting`;
}

function updateSources() {
  const items = state.inbox.filter((item) => item.kind !== "catch-up");
  el.sources.replaceChildren();
  for (const app of SOURCE_TILES) {
    const mine = items.filter((item) => (item.app ?? "t3") === app);
    const need = mine.reduce((sum, item) => sum + (item.needsYou ?? 0), 0);
    const tile = document.createElement("li");
    tile.className = "src";
    tile.dataset.app = app;
    tile.dataset.lit = String(mine.length > 0);
    tile.style.setProperty("--service", APP_COLOR[app]);
    tile.title = `${APP_NAME[app]}: ${mine.length} waiting${need > 0 ? `, ${need} need you` : ""}`;
    tile.append(
      appTileNode(app, 44),
      el_("span", "name", APP_NAME[app]),
      el_("span", need > 0 ? "need" : "count", mine.length > 0 ? waitingWords(mine.length, need) : "nothing waiting"),
    );
    el.sources.append(tile);
  }

  // Projects with something waiting, most urgent first. Gmail and Notion are sources, not projects.
  const byProject = new Map<string, { app: AppId; count: number; need: number }>();
  for (const item of items) {
    if (!item.project || !projectNode(item.project)) continue;
    const entry = byProject.get(item.project) ?? { app: item.app ?? "t3", count: 0, need: 0 };
    entry.count += 1;
    entry.need += item.needsYou ?? 0;
    byProject.set(item.project, entry);
  }
  el.projects.replaceChildren();
  [...byProject.entries()].sort((a, b) => b[1].need - a[1].need || b[1].count - a[1].count).forEach(([project, entry]) => {
    const row = document.createElement("li");
    row.title = `${project}: ${entry.count} waiting${entry.need > 0 ? `, ${entry.need} need you` : ""}`;
    const tile = projectNode(project, 28);
    if (tile) row.append(tile);
    row.append(el_("span", "name", project), el_("span", entry.need > 0 ? "need" : "count", waitingWords(entry.count, entry.need)));
    el.projects.append(row);
  });
  el.projectsCard.hidden = byProject.size === 0;
}

function deskAvailable(): boolean {
  return !state.demo && (SERVER_IS_CLOUD || state.cloud);
}

function setDeskMessage(message: string) {
  deskMessage = message;
  updateDesk();
}

/** The phone card: code entry while unpaired, status + Disconnect while paired. */
function updateDesk() {
  const paired = state.desk !== null;
  const available = deskAvailable();
  setText(el.deskStatus, pairingStatusText({
    paired,
    deskName: state.desk?.name,
    online: state.desk?.online,
  }));
  el.deskStatus.dataset.state = paired ? (state.desk?.online ? "online" : "offline") : "off";
  el.deskForm.hidden = paired;
  el.deskCode.disabled = !available || pairInFlight;
  el.pairDesk.disabled = !available || pairInFlight || Boolean(workspaceChangeProblem());
  setText(el.pairDesk, pairInFlight ? "Connecting..." : "Connect");
  el.unpairDesk.hidden = !paired;
  el.unpairDesk.disabled = unpairInFlight || Boolean(workspaceChangeProblem());
  setText(el.unpairDesk, unpairInFlight ? "Disconnecting..." : "Disconnect");
  const fallback = workspaceChangeProblem() ?? (!available
    ? "Pairing works in the Pinpoint Cloud build."
    : paired
      ? "The glasses now show this computer's inbox."
      : "The code is shown in the desk terminal.");
  setText(el.deskNote, deskMessage || fallback);
  el.deskNote.dataset.state = deskMessage && !paired ? "error" : "hint";
}

function workspaceChangeProblem(): string | undefined {
  if (sendInFlight || state.sending || ownWrites.size) return "Wait for the current send to finish.";
  if (voiceInFlight || state.transcribing || state.recordingStartedAt !== null) return "Finish the voice note before changing computers.";
  if (state.pendingReview === "storage") return "Notes aren't saved. Keep this review open.";
  return undefined;
}

/** A credential switch must not reuse an old desk's words, timer or late response. */
async function prepareWorkspaceChange(): Promise<boolean> {
  suspendThreadActions();
  ++workspaceEpoch;
  ++samplePoll;
  ++openEpoch;
  clearTimeout(tapTimer);
  tapTimer = undefined;
  state = pauseReading(state);
  discardRecording();
  state = backToInbox(state);
  render();
  flushReviewSave();
  try {
    // A queued note PUT still belongs to the old credential. Never rotate the
    // credential until it finishes; unresolved words already have a local copy.
    await waitForReviewSave(savedWrites);
    for (const [threadId, history] of Object.entries(state.olderDrafts)) {
      if (!history.some(draft => draft.notes.length)) continue;
      const key = await historyKey(threadId);
      if (!key || !storeNoteHistory(key, history)) {
        setDeskMessage("Earlier notes didn't save. Keep this computer connected.");
        return false;
      }
    }
    return true;
  } catch {
    setDeskMessage("Notes are still saving. Wait, then try again.");
    return false;
  }
}

function clearWorkspaceState() {
  // Reads begun during the pairing wait still used the outgoing credential.
  ++workspaceEpoch;
  reviewRevisions.reset();
  pendingReviewId = undefined;
  confirmedReview = undefined;
  historyLocation = null;
  savedHistory = null;
  journalScope = null;
  state = resetWorkspace(state);
}

async function connectDesk() {
  if (pairInFlight || unpairInFlight) return;
  const blocked = workspaceChangeProblem();
  if (blocked) { setDeskMessage(blocked); return; }
  if (!deskAvailable()) {
    setDeskMessage("Pairing works in the Pinpoint Cloud build.");
    return;
  }
  const code = normalizePairCode(el.deskCode.value);
  if (!code) {
    setDeskMessage("Enter the 8-character code from your computer.");
    el.deskCode.focus();
    return;
  }
  if (!api.pair) {
    setDeskMessage("This build cannot pair with a computer.");
    return;
  }
  pairInFlight = true;
  setDeskMessage("");
  try {
    if (!await prepareWorkspaceChange()) return;
    const result = await api.pair(formatPairCode(code) ?? code);
    if (!result.ok || !result.token) {
      setDeskMessage(result.error ?? "That code didn't work. Ask your computer for a new one.");
      return;
    }
    await setDeskToken(result.token);
    clearWorkspaceState();
    el.deskCode.value = "";
    state = {
      ...state,
      desk: result.desk ? { name: result.desk.name, online: true } : state.desk,
      workspace: "desk",
    };
    setDeskMessage(`Paired with ${result.desk?.name ?? "your computer"}.`);
    render();
    console.info(`[pinpoint] paired desk="${result.desk?.name ?? ""}"`);
    await loadInbox(false);
  } catch (error) {
    console.warn("[pinpoint] pair", error);
    setDeskMessage(
      isNetworkFailure(error)
        ? "Can't reach Pinpoint Cloud. Check your phone's internet."
        : "Couldn't pair. Try again.",
    );
  } finally {
    pairInFlight = false;
    render();
  }
}

async function disconnectDesk() {
  if (pairInFlight || unpairInFlight) return;
  const blocked = workspaceChangeProblem();
  if (blocked) { setDeskMessage(blocked); return; }
  unpairInFlight = true;
  setDeskMessage("");
  try {
    if (!await prepareWorkspaceChange()) return;
    await api.unpair?.();
    await setDeskToken(null);
    clearWorkspaceState();
    state = { ...state, desk: null, workspace: "sample" };
    el.deskCode.value = "";
    setDeskMessage("Disconnected. The glasses show the sample workspace again.");
    render();
    console.info("[pinpoint] unpaired desk");
    await loadInbox(false);
  } catch (error) {
    console.warn("[pinpoint] unpair", error);
    setDeskMessage("Couldn't disconnect. Try again.");
  } finally {
    unpairInFlight = false;
    render();
  }
}

function ifInboxEmpty() {
  return state.screen === "inbox" && state.inbox.length === 0;
}

function updateMode() {
  document.body.dataset.mode = state.demo ? "demo" : "live";
}

function checkProblem(error: unknown): ReviewCheckCode {
  if (error instanceof ReviewCheckError) return error.code;
  if (error instanceof ApiFailure) {
    if (error.timedOut) return "save_timed_out";
    if (error.responseCode === "changed") return "version_changed";
    if (error.responseCode === "client_update_required" || error.responseCode === "desk_update_required") return error.responseCode;
  }
  return "save_failed";
}

function reviewDiagnostic(code: ReviewCheckCode) {
  console.info(`[pinpoint] review-confirm ${code}`);
}

function saveProblem(error: unknown): string {
  const issue = writeIssue(error);
  return staleReviewNotice(issue, state.reviewApp ?? undefined) ?? knownSendError(issue, state.reviewApp ?? undefined) ?? REVIEW_PROBLEM[checkProblem(error)];
}

function flushReviewSave() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const launch = scheduledSave;
  scheduledSave = undefined;
  launch?.();
}

function keepReviewWords(draft: ReviewDraft): string | undefined {
  const id = newDeviceId();
  if (!keepPendingReview(journalScope, draft, id, pendingReviewId)) {
    state = setFlash({ ...state, pendingReview: "storage" }, PENDING_STORAGE_FAILED, Date.now(), 6_000);
    return;
  }
  pendingReviewId = id;
  state = { ...state, pendingReview: "saving" };
  return id;
}

function finishSavingWords(scope: string | null, id: string) {
  // The receipt has already matched the exact saved content.
  const removed = forgetPendingReview(scope, id);
  if (pendingReviewId === id) {
    state = { ...state, pendingReview: removed ? undefined : "unsaved" };
    if (removed) pendingReviewId = undefined;
  }
}

function maybePersist(previous: State, next: State, retry = false) {
  // Reading/highlighting is not a review write. In particular never PUT an
  // empty review as part of preparing a send.
  if (!retry && (previous.deck !== next.deck || previous.notes === next.notes)) return;
  const draft = draftFor(next, Date.now());
  if (!draft || next.draftCheckFailed || reviewSendUnconfirmed(next) || next.staleReview || next.pendingEdit) return;
  const scope = journalScope;
  const id = draft.notes.length ? keepReviewWords(draft) : undefined;
  if (draft.notes.length && !id) return;
  if (!draft.sourceVersion) {
    if (id) state = setFlash({ ...state, pendingReview: "unsaved" }, SEND_TEXT.update, Date.now(), 6_000);
    return;
  }
  const destination = api;
  const epoch = openEpoch;
  const ticket = reviewRevisions.begin();
  clearTimeout(saveTimer);
  scheduledSave = () => {
    savedWrites = savedWrites.then(async () => {
      try {
        const saved = await destination.putReview(draft);
        verifyReviewSave(next.deck!, draft, saved);
        if (!next.demo && next.workspace !== "sample" && !saved.revision) throw new ReviewCheckError("revision_missing");
        const latest = reviewRevisions.resolve(ticket, saved.revision, undefined, saved);
        if (id) finishSavingWords(scope, id);
        if (latest && state.deck === next.deck) render();
      } catch (error) {
        const problem = saveProblem(error);
        if (!reviewRevisions.resolve(ticket, undefined, problem, undefined, checkProblem(error))) return;
        reviewDiagnostic(checkProblem(error));
        if (id && pendingReviewId === id) state = setFlash({ ...state, pendingReview: "unsaved" }, problem, Date.now(), 6_000);
        const stale = problem === SEND_TEXT.draft || problem === SEND_TEXT.output;
        if (stale && epoch === openEpoch && state.notes.length && state.deck?.threadId === draft.threadId && sameSource(state.deck, draft) && !state.sending) {
          state = reviewChanged(state, problem, Date.now());
        }
        if (epoch === openEpoch && state.deck === next.deck) render();
      }
    });
  };
  saveTimer = setTimeout(flushReviewSave, 300);
}

function validConfirmation(confirmation: ReviewConfirmation): boolean {
  return confirmation.epoch === openEpoch && confirmation.surfaceEpoch === reviewSurfaceEpoch && confirmation.deck === state.deck && confirmation.notes === state.notes &&
    confirmation.recipient === state.deck?.recipient && confirmation.input.sourceVersion === state.deck?.sourceVersion &&
    confirmation.seen === state.seen && confirmation.started === state.countdownStartedAt &&
    confirmation.input.revision === reviewRevisions.current() && !scheduledSave && !state.pendingEdit && !state.staleReview;
}

function prepareReviewCountdown() {
  const candidate = state;
  const deck = candidate.deck!;
  const epoch = openEpoch;
  const surfaceEpoch = reviewSurfaceEpoch;
  // Show the decision, with no ticking timer, while the desk saves the words.
  state = cancelCountdown(candidate);
  if (preparingReview) { render(); return; }
  preparingReview = true;
  const visible = state;
  state = setFlash(state, SAVE_WAIT, Date.now(), 15_000);
  render();
  void (async () => {
    try {
      flushReviewSave();
      await waitForReviewSave(savedWrites);
      const unchanged = () => state.deck === deck && openEpoch === epoch && reviewSurfaceEpoch === surfaceEpoch && state.screen === visible.screen &&
        state.notes === candidate.notes && state.seen === candidate.seen && state.decisionFocus === visible.decisionFocus;
      if (!unchanged() || !surfaceVisible() || state.staleReview) {
        reviewDiagnostic("surface_changed");
        return;
      }
      if (reviewRevisions.problem) {
        reviewDiagnostic(reviewRevisions.problemCode ?? "save_failed");
        state = setFlash(state, reviewRevisions.problem, Date.now(), 6_000);
        return;
      }
      if (state.pendingReview === "unsaved" || state.pendingReview === "storage") throw new ReviewCheckError("save_failed");
      if (candidate.pendingEdit || state.pendingEdit) throw new ReviewCheckError("save_timed_out");
      if (state.draftCheckFailed) throw new ReviewCheckError("review_unreadable");
      const draft = draftFor(candidate, Date.now())!;
      if (!draft.sourceVersion) throw new ReviewCheckError("desk_update_required");
      const requireRevision = !candidate.demo && candidate.workspace !== "sample";
      if (!draft.notes.length && requireRevision) {
        if (!api.getReview) throw new ReviewCheckError("review_unreadable");
        let fresh: ReviewDraft | undefined;
        await waitForReviewSave(api.getReview(deck.threadId).then(receipt => { fresh = receipt; }));
        if (!unchanged() || !surfaceVisible()) return;
        if (!fresh || !Array.isArray(fresh.notes)) throw new ReviewCheckError("review_unreadable");
        if (fresh.threadId !== deck.threadId || !sameSource(deck, fresh)) throw new ReviewCheckError("version_changed");
        reviewRevisions.reset(fresh.revision, fresh);
        if (fresh.notes.length) {
          state = openDeck(collectDrafts(state, deck, fresh, true), deck, candidate.legacyReview);
          if (candidate.screen === "decision") state = showDecisions(startReading(state));
          state = setFlash(state, "Saved notes found. Not sent.", Date.now(), 6_000);
          return;
        }
        verifyReviewSave(deck, draft, fresh);
      } else if (draft.notes.length || reviewRevisions.hasNoteWrites) {
        const receipt = reviewRevisions.receipt;
        if (!receipt) throw new ReviewCheckError("review_unreadable");
        verifyReviewSave(deck, draft, receipt);
      }
      // Do not silently convert a note to an objection at Send time.
      if (candidate.decisionSend && candidate.reviewApp === "t3" && deck.attention === "plan" &&
          draft.notes.length && draft.notes.every(note => note.verdict !== "object" && !note.pointId.startsWith("s:"))) {
        state = setFlash(state, "Make a change note. Nothing sent.", Date.now(), 6_000);
        return;
      }
      const input = confirmationFor(deck, draft, reviewRevisions.current(), requireRevision);
      if (!input)
        throw new ReviewCheckError("revision_missing");
      if (candidate.reviewApp === "gmail" && (!input.sourceVersion || !gmailRecipientLines(deck.recipient).length)) {
        state = setFlash(state, SEND_TEXT.gmail, Date.now(), 6_000);
        return;
      }
      if (!unchanged() || !surfaceVisible()) return;
      const started = Date.now();
      confirmedReview = { deck, recipient: deck.recipient, draft, input: Object.freeze(input), notes: candidate.notes, seen: candidate.seen, started, requestKey: newDeviceId(), epoch, surfaceEpoch };
      state = { ...state, screen: "countdown", focus: candidate.focus, decisionSend: candidate.decisionSend,
        countdownStartedAt: started, flash: null };
    } catch (error) {
      reviewDiagnostic(checkProblem(error));
      if (openEpoch === epoch && state.deck === deck && state.screen === visible.screen) {
        state = setFlash(state, saveProblem(error), Date.now(), 6_000);
      }
    } finally {
      preparingReview = false;
      if (state.flash?.text === SAVE_WAIT) state = clearFlash(state);
      render();
    }
  })();
}

function scheduleClock() {
  clearTimeout(clockTimer);
  const now = Date.now();
  if (state.screen === "outline" && surfaceVisible() && state.reading?.outlineUntil != null) {
    const due = state.reading.outlineUntil;
    clockTimer = setTimeout(() => {
      if (surfaceVisible()) state = openSection(state, Date.now(), true);
      render();
    }, Math.max(20, due - now));
    return;
  }
  if (state.screen === "reader" && surfaceVisible() && state.reading?.reader.playing && state.reading.reader.nextAt !== null) {
    const due = state.reading.reader.nextAt;
    const footerAt = state.reading.controlsUntil;
    const next = footerAt !== null && footerAt > now ? Math.min(footerAt, due) : due;
    clockTimer = setTimeout(() => {
      if (surfaceVisible()) state = tickReading(state, Date.now());
      render();
    }, Math.max(20, next - now));
    return;
  }
  if (state.recordingStartedAt !== null) {
    const delay = recordingTickDelay(now, state.recordingStartedAt);
    if (delay <= 0) {
      void stopRecording();
      return;
    }
    clockTimer = setTimeout(() => render(), Math.max(60, delay));
    return;
  }
  if (state.screen === "countdown" && state.countdownStartedAt !== null) {
    // One pane update per second, then the send itself. A tap cancels first.
    if (countdownDue(state, now)) {
      if (state.message) void sendThreadMessage();
      else void sendReview();
      return;
    }
    const elapsed = now - state.countdownStartedAt;
    clockTimer = setTimeout(() => render(), Math.max(60, 1_000 - (elapsed % 1_000) + 30));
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
    clockTimer = setTimeout(finishSent, state.receiptAt + RECEIPT_HOLD_MS - now);
    return;
  }
  if (state.flash) {
    if (state.flash.until <= now) {
      state = clearFlash(state);
      return;
    }
    clockTimer = setTimeout(() => render(), state.flash.until - now);
  }
}

function handleInput(input: Input, fromGlasses = false) {
  // A gesture delivered by the active SDK capture box proves the native
  // display just accepted input, even if the companion window is still hidden.
  if (fromGlasses && !nativeOverlay && ["tap", "double", "up", "down"].includes(input.kind)) {
    pageBecameHidden = false;
    visibilityResume = undefined;
  }
  if (input.kind === "audio") {
    if (state.recordingStartedAt !== null) {
      recorder.push(input.pcm);
      if (silence.push(input.pcm)) void stopRecording();
    }
    return;
  }
  if (input.kind === "hold") {
    // The OS claims tap-then-hold for its own contextual menu and then delivers
    // the choice as `menu`. This raw pair is for hosts that do not claim it;
    // cancel the pending 260 ms tap so it cannot fire under the overlay.
    clearTimeout(tapTimer);
    tapTimer = undefined;
    const wasPlaying = state.reading?.reader.playing;
    if (input.phase === "start") {
      state = pauseReading(state);
      if (livePage().menu.length) livePoll.setKey(null);
    }
    if (wasPlaying) render();
    console.info(`[pinpoint] hold ${input.phase}`);
    return;
  }
  if (input.kind === "wear") {
    clearTimeout(tapTimer);
    tapTimer = undefined;
    void applyWear(input.worn);
    return;
  }
  if (input.kind === "exit") {
    nativeOverlay = true;
    livePoll.setKey(null);
    state=pauseReading(state);
    console.info(`[pinpoint] exit reason=${input.reason} abnormal=${input.abnormal}`);
    clearTimeout(tapTimer);
    tapTimer = undefined;
    recorder.stop();
    void hardware?.mic(false);
    suspendThreadActions();
    state = endRecording(state);
    clearTimeout(clockTimer);
    discardRecording();
    return;
  }
  if (input.kind === "surface") {
    // The host reports ENTER when a foreground overlay appears (menu/exit
    // dialog), and EXIT when that overlay gives the display back to Pinpoint.
    nativeOverlay = input.enter;
    visibilityResume = undefined;
    // A deliberate Resume/Pace choice takes effect after the menu closes.
    // Without such a choice the earlier ENTER event has already paused reading.
    if (input.enter || Date.now() - lastMenuAt >= MENU_SURFACE_GRACE_MS) state = pauseReading(state);
    if (input.enter) suspendThreadActions();
    // Opening or closing the menu or the exit dialog also delivers a foreground
    // event; a queued tap must not land under that overlay.
    clearTimeout(tapTimer);
    tapTimer = undefined;
    // Choosing a hold-menu entry that starts the microphone (Ask, New task) is followed by the menu
    // overlay closing, which the host reports as a foreground change. That is not a reason to stop.
    if (state.recordingStartedAt !== null && Date.now() - lastMenuAt < MENU_SURFACE_GRACE_MS) {
      console.info(`[pinpoint] surface enter=${input.enter} ignored right after a menu choice`);
      render();
      return;
    }
    if (!input.enter) {
      onForeground();
    } else if (abortRecording("Recording stopped")) {
      console.info("[pinpoint] recording stopped by background");
    }
    render();
    return;
  }
  if (input.kind === "menu") {
    clearTimeout(tapTimer);
    tapTimer = undefined;
    void handleMenu(input.id);
    return;
  }
  if (input.kind === "up" || input.kind === "down") {
    const now = performance.now();
    if (!shouldAcceptSwipe(now, lastSwipeAt)) return;
    lastSwipeAt = now;
    clearTimeout(tapTimer);
    tapTimer = undefined;
    const before = state;
    if (state.screen === "inbox") {
      // A list event without an index means the first row, not "keep the old
      // highlight". A host without a native list (the browser preview, or a
      // ring event that bypasses it) still moves our own highlight.
      if (input.fromList) state = setInboxFocus(state, input.listIndex ?? 0);
      else state = moveFocus(state, input.kind === "up" ? -1 : 1);
    } else {
      state = moveFocus(state, input.kind === "up" ? -1 : 1);
    }
    maybePersist(before, state);
    render();
    if (state.screen === "review") {
      console.info(`[pinpoint] focus=${state.focus + 1}`);
    }
    return;
  }
  if (input.kind === "tap" && state.screen === "countdown" && !state.sending) {
    // Unlike other taps, Undo is unambiguous and must work during the last 260ms.
    clearTimeout(tapTimer);
    tapTimer = undefined;
    lastUndoAt = performance.now();
    void dispatch("tap");
    return;
  }
  if (input.kind === "double") {
    clearTimeout(tapTimer);
    tapTimer = undefined;
    const now = performance.now();
    if (now - lastDoubleAt < 350 || now - lastUndoAt < 350) return;
    lastDoubleAt = now;
    dispatch("double");
    return;
  }
  const before = state;
  if (state.screen === "inbox" && input.fromList) {
    state = setInboxFocus(state, input.listIndex ?? 0);
  }
  maybePersist(before, state);
  render();
  clearTimeout(tapTimer);
  const tappedIndex = input.fromList ? input.listIndex : undefined;
  const tapScreen = state.screen;
  const tapRun = state.live?.snapshot.runId;
  const tapReply = state.live?.reply;
  tapTimer = setTimeout(() => {
    tapTimer = undefined;
    if (state.screen === tapScreen && state.live?.snapshot.runId === tapRun && state.live?.reply === tapReply) void dispatch("tap", tappedIndex);
  }, 260);
}

async function dispatch(kind: "tap" | "double", listIndex?: number) {
  const before = state;
  const result = kind === "tap" ? press(state, Date.now(), listIndex) : doubleTap(state, Date.now());
  state = result.state;
  if (before.screen === "countdown" && state.screen !== "countdown" && !before.sending) ++reviewSurfaceEpoch;
  if (before.screen !== state.screen) {
    console.info(`[pinpoint] screen ${before.screen}->${state.screen}`);
  }
  if (before.recordingStartedAt !== null && state.recordingStartedAt === null && result.effect?.type !== "record-stop") {
    discardRecording();
  }
  maybePersist(before, state);
  render();
  if (result.effect) await runEffect(result.effect);
  if (!legacyReview && before.screen !== "inbox" && state.screen === "inbox") void loadInbox(true);
}

async function runEffect(effect: Effect) {
  switch (effect.type) {
    case "exit":
      console.info("[pinpoint] exit-dialog");
      if (hardware) {
        await hardware.exit();
      } else {
        setText(el.host, "Exit dialog is shown on the glasses only");
      }
      break;
    case "open":
      await openThread(effect.index);
      break;
    case "read-reply":
      await openFreshReply(effect.deck);
      break;
    case "send":
      await sendReview();
      break;
    case "record-start":
      await startRecording();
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
      discardRecording();
      break;
    case "wear-refresh":
      await loadInbox(true);
      break;
  }
}

/**
 * On/off the head. Off mid-recording drops the audio; on lands on the inbox with the status line and
 * "Since you looked" and reloads it, with no gesture. ?mock=1 has no sensor: simulateWear() is the switch.
 */
async function applyWear(worn: boolean) {
  const before = state;
  const result = wearChanged(state, worn);
  state = result.state;
  if (!worn) suspendThreadActions();
  console.info(`[pinpoint] wear=${worn ? "on" : "off"}${before.screen !== state.screen ? ` screen ${before.screen}->${state.screen}` : ""}`);
  maybePersist(before, state);
  render();
  if (result.effect) await runEffect(result.effect);
}

/** For the browser preview and the website: a stand-in for the wear sensor. */
export function simulateWear(worn: boolean) {
  const mock = api as { simulateWear?: (on: boolean) => void };
  mock.simulateWear?.(worn);
  void applyWear(worn);
}

declare global {
  interface Window { pinpoint?: { simulateWear: (worn: boolean) => void; worn: () => boolean | null } }
}
window.pinpoint = { simulateWear, worn: () => state.worn };

// ?mock=1&wear=2000 : two seconds after boot, take the glasses off and put them on (for the simulator).
const wearDemo = Number(params.get("wear"));
if (forceMock && Number.isFinite(wearDemo) && wearDemo > 0) {
  setTimeout(() => {
    simulateWear(false);
    setTimeout(() => simulateWear(true), 600);
  }, wearDemo);
}

function unreachableText(): string {
  if (state.desk && !state.desk.online) {
    return "Your computer is offline.\nStart npm run desk, then tap to retry.";
  }
  return state.cloud
    ? "Can't reach Pinpoint Cloud.\nCheck your phone's internet.\nTap to retry."
    : "Can't reach the local server.\nStart it, then tap to retry.";
}

function shortUnreachable(): string {
  if (state.desk && !state.desk.online) return "Your computer is offline. Tap to retry.";
  return state.cloud
    ? "Can't reach Pinpoint Cloud. Tap to retry."
    : "Can't reach the local server. Tap to retry.";
}

async function loadInbox(silent: boolean) {
  const epoch = workspaceEpoch;
  if (inboxInFlight === epoch) return;
  inboxInFlight = epoch;
  try {
    if (!silent) {
      state = markLoading(state);
      render();
    }
    const [inboxResult, healthResult] = await Promise.allSettled([api.inbox(), api.health()]);
    if (epoch !== workspaceEpoch) return;
    if (inboxResult.status === "fulfilled") {
      state = adoptInbox(state, inboxResult.value.items, {
        demo: api.mode === "demo",
        offline: false,
        status: inboxResult.value.status ?? null,
      });
      if (healthResult.status === "fulfilled") state = applyHealth(state, healthResult.value);
      const scope = await historyKey("send-journal-v1");
      if (epoch !== workspaceEpoch) return;
      journalScope = scope;
    } else {
      console.warn("[pinpoint] inbox", inboxResult.reason);
      if (healthResult.status === "fulfilled") state = applyHealth(state, healthResult.value);
      if (!silent || state.screen === "inbox") state = markOffline(state, unreachableText());
    }
    render();
  } finally {
    if (inboxInFlight === epoch) inboxInFlight = undefined;
  }
  if (state.screen === "inbox") {
    console.info(`[pinpoint] screen=inbox items=${state.inbox.length}${state.demo ? " demo" : ""}`);
    console.info(`[pinpoint] inbox-ids=${state.inbox.map((item) => item.threadId).join(",")}`);
    console.info(`[pinpoint] inbox-header="${pageFor(state, Date.now()).title}"`);
  }
}

async function boot() {
  console.info(`[pinpoint] server=${forceMock ? "mock" : SERVER_URL}`);
  const [persona, readingWpm] = await Promise.all([getSamplePersona(), getReadingPace()]);
  state = { ...state, persona, readingWpm };
  if (!forceMock) {
    api = new HttpPinpointApi(SERVER_URL, { sample: persona });
    await loadInbox(false);
  } else {
    api.setSample?.(persona);
    const [result, health] = await Promise.all([api.inbox(), api.health()]);
    state = adoptInbox(state, result.items, { demo: true, offline: false, status: result.status ?? null });
    state = applyHealth(state, health);
    journalScope = await historyKey("send-journal-v1");
    render();
  }
  console.info(`[pinpoint] mode=${state.demo ? "demo" : "live"} screen=inbox items=${state.inbox.length}`);
  console.info(`[pinpoint] inbox-ids=${state.inbox.map((item) => item.threadId).join(",")}`);
  console.info(`[pinpoint] inbox-header="${pageFor(state, Date.now()).title}"`);
}

async function openThread(index: number) {
  const item = state.inbox[index];
  if (!item) return;
  await openThreadItem(item);
}

async function retryDeck() {
  const threadId = state.reviewThreadId;
  if (!threadId) return;
  const item = state.inbox.find((entry) => entry.threadId === threadId) ?? {
    threadId,
    title: state.reviewTitle || threadId,
    project: "",
    attention: "report",
    summary: "",
    updatedAt: new Date().toISOString(),
    deckReady: false,
    pointCount: 0,
    draftNotes: 0,
  } satisfies InboxItem;
  const previous = state.staleReview && state.deck ? state.deck : undefined;
  await openThreadItem(item, undefined, previous);
}

async function pollLive(threadId: string, signal: AbortSignal) {
  try {
    const snapshot = await api.live?.(threadId, signal);
    if (!snapshot) throw new Error("Live is not available");
    if (signal.aborted) return;
    state = acceptLive(state, snapshot);
    render();
    const view = state.live;
    if (!view || state.screen !== "live" || signal.aborted) return;
    const expected = newReplyId(view);
    if (expected && !view.reply) {
      const deck = await api.deck(threadId, signal);
      if (!signal.aborted && !("pending" in deck)) {
        state = attachReply(state, deck);
        render();
      }
    }
  } catch {
    if (signal.aborted || state.screen !== "live" || state.live?.snapshot.threadId !== threadId) return;
    state = { ...state, live: { ...state.live, error: "Live update unavailable" } };
    render();
  }
}

function threadRow(threadId: string): InboxItem {
  const known = state.inbox.find(item => item.threadId === threadId);
  const fallback: InboxItem = { threadId, title: state.deck?.title ?? state.reviewTitle ?? "Thread", project: "",
    attention: state.deck?.attention ?? "report", summary: "", updatedAt: new Date().toISOString(),
    deckReady: false, pointCount: 0, draftNotes: 0, app: "t3" };
  return known ?? fallback;
}

async function openFreshReply(deck: Deck) {
  // A confirmed finished run can still have an older working row in the inbox.
  // Don't hide the decision for the newly loaded assistant answer based on that row.
  state = { ...state, inbox: state.inbox.map(item => item.threadId === deck.threadId
    ? { ...item, kind: "review", runId: undefined, startedAt: undefined, attention: deck.attention }
    : item) };
  await openThreadItem({ ...threadRow(deck.threadId), kind: "review" }, undefined, undefined, deck);
}

async function sendThreadMessage() {
  const now = Date.now();
  const message = state.message;
  if (!message || sendInFlight || state.sending) return;
  if (!surfaceVisible() || !allowMessageSend(state, now)) {
    if (message.input.intent === "approve" && surfaceVisible()) {
      const busy = state.inbox.some(row => row.threadId === message.threadId && row.kind === "working");
      state = applyMessageFailure(state, { ok: false, threadId: message.threadId,
        error: busy ? SEND_TEXT.busy : "Approval changed. Nothing sent.", code: "not_allowed" }, now);
    } else state = cancelCountdown(state);
    render();
    return;
  }
  sendInFlight = true;
  const record = messageRecord(message);
  const scope = journalScope;
  const surface = reviewSurfaceEpoch;
  const epoch = openEpoch;
  const started = state.countdownStartedAt;
  const destination = api;
  let dispatched = false;
  const sameAttempt = () => openEpoch === epoch && state.message?.requestKey === message.requestKey &&
    state.countdownStartedAt === started && state.screen === "countdown";
  const liveAttempt = () => sameAttempt() && surface === reviewSurfaceEpoch && surfaceVisible() &&
    allowMessageSend(state, Date.now());
  const dispatchNow = () => {
    if (!liveAttempt()) return false;
    dispatched = true;
    state = markSending({ ...state, message: { ...message, attempts: message.attempts + 1 } });
    queueMicrotask(render);
    return true;
  };
  ownWrites.add(record.requestKey);
  try {
    const reservation = await reserveWriteAcrossScreens(scope, record);
    if (reservation === "reserved" && (!liveAttempt() || !destination.message)) {
      await settleWriteAcrossScreens(scope, record);
      return;
    }
    if (!liveAttempt()) return;
    if (reservation !== "reserved") {
      state = messageNetworkFailure(state);
      if (reservation === "unavailable") state = { ...state, message: { ...state.message!, error: WRITE_STORAGE_FAILED } };
      return;
    }
    if (destination.mode === "demo" && !dispatchNow()) {
      await settleWriteAcrossScreens(scope, record);
      return;
    }
    const result = await destination.message!(message.threadId, message.input, message.requestKey, dispatchNow);
    const failure = !result.ok || isUncertainWriteCode(result.code) ? writeFailure(result, "t3") : undefined;
    await settleWriteAcrossScreens(scope, record, failure?.uncertain ? failure.notice : result.ok && !result.mode ? SEND_TEXT.acceptedNoMode : undefined);
    if (!sameAttempt()) return;
    if (failure?.uncertain) { state = messageNetworkFailure(state); return; }
    if (!result.ok) {
      if (isSourceChanged(result) && message.input.intent === "approve") {
        state = closeMessage(state);
        await openThreadItem({ ...threadRow(message.threadId), kind: "review" }, "New output. Read it first.", { sourceMessageId: message.input.expectedMessageId, sourceVersion: message.input.expectedSourceVersion });
      } else {
        state = applyMessageFailure(state, result, Date.now());
      }
      return;
    }
    const lastMessage = state.live?.baseline ?? state.live?.snapshot.latestMessageId;
    const live = openLive(state, threadRow(message.threadId), deliveryWords(result, message.input.intent), lastMessage);
    state = result.mode ? live : applyMessageFailure({ ...live, message: { ...message, returnTo: "live" } },
      { ok: true, threadId: message.threadId }, Date.now());
  } catch (error) {
    if (!dispatched) {
      await settleWriteAcrossScreens(scope, record);
      if (sameAttempt() && liveAttempt()) state = applyMessageFailure(state,
        { ok: false, threadId: message.threadId, code: "not_allowed", error: "Couldn't connect. Nothing sent." }, Date.now());
      return;
    }
    const failure = writeFailure(writeIssue(error), "t3");
    await settleWriteAcrossScreens(scope, record, failure.uncertain ? failure.notice : undefined);
    if (sameAttempt()) {
      state = messageNetworkFailure(state);
      if (!failure.uncertain && state.message) state = { ...state, message: { ...state.message, error: failure.notice } };
    }
  } finally {
    ownWrites.delete(record.requestKey);
    sendInFlight = false;
    render();
  }
}

async function openThreadItem(item: InboxItem, notice?: string, previousVersion?: { sourceMessageId?: string; sourceVersion?: string }, knownDeck?: Deck) {
  flushReviewSave();
  const request = ++openEpoch;
  journalScope = await historyKey("send-journal-v1");
  if (request !== openEpoch) return;
  reviewRevisions.reset();
  pendingReviewId = undefined;
  state = { ...state, pendingReview: undefined };
  if (item.kind === "working") {
    state = openLive(state, item);
    render();
    return;
  }
  state = startReview(state, item);
  historyLocation = null;
  if (notice) state = setFlash(state, notice, Date.now(), DECK_WAIT_MS);
  render();
  console.info(`[pinpoint] opening=${item.threadId}`);
  const deadline = Date.now() + DECK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const result = knownDeck ?? await api.deck(item.threadId);
      if (state.loadingThreadId !== item.threadId || request !== openEpoch) return;
      if ("pending" in result || (previousVersion && sameSource(result, previousVersion))) {
        await sleep(900);
        continue;
      }
      if (item.kind !== "catch-up") {
        const [draft, key] = await Promise.all([
          savedWrites.then(() => api.getReview?.(item.threadId)).catch(() => null),
          historyKey(item.threadId),
        ]);
        if (state.loadingThreadId !== item.threadId || request !== openEpoch) return;
        historyLocation = key ? { threadId: item.threadId, key } : null;
        const local = state.olderDrafts[item.threadId];
        if (!local && key) {
          const saved = readNoteHistory(key);
          if (saved.length) state = { ...state, olderDrafts: { ...state.olderDrafts, [item.threadId]: saved } };
        }
        const lock = item.app === "gmail" && key ? readGmailSendLock(key, result) : undefined;
        // Archive old remote notes even when a durable lock supplies the current ones.
        state = collectDrafts(state, result, draft ?? undefined, Boolean(draft));
        const pending = pendingReviews(journalScope).filter(record => record.draft.threadId === item.threadId);
        for (const record of pending.filter(record => !sameSource(result, record.draft))) {
          state = collectDrafts(state, result, { ...record.draft, seen: [], pending: true });
        }
        const latest = pending.filter(record => sameSource(result, record.draft)).at(-1);
        if (latest) {
          pendingReviewId = latest.id;
          state = collectDrafts({ ...state, pendingReview: "unsaved" }, result,
            { ...latest.draft, seen: [] }, true);
        }
        const selected = state.drafts[item.threadId];
        if (draft && sameSource(result, draft)) {
          try {
            verifyReviewSave(result, { ...draft, notes: selected?.notes ?? [] }, draft);
            reviewRevisions.reset(draft.revision, draft);
          } catch { /* Local words aren't yet confirmed by the desk. */ }
        }
        if (lock) state = collectDrafts(state, result, lock);
        if ((draft === null && !legacyReview) || (item.app === "gmail" && !key)) state = { ...state, draftCheckFailed: true };
      }
      const before = state;
      state = openDeck(state, result, legacyReview);
      if (!legacyReview || notice) state = startReading(state, true, surfaceVisible() ? Date.now() : undefined, !notice);
      if (notice) state = setFlash(state, notice, Date.now(), 4_500);
      if (legacyReview) maybePersist(before, state);
      render();
      if (legacyReview) console.info(`[pinpoint] screen=review thread=${result.threadId} focus=${state.focus + 1} points=${result.points.length}`);
      if (legacyReview) console.info(`[pinpoint] review-header="${pageFor(state, Date.now()).title}"`);
      return;
    } catch (error) {
      console.warn("[pinpoint] deck", error);
      if (state.loadingThreadId !== item.threadId || request !== openEpoch) return;
      state = deckFailed(
        state,
        isNetworkFailure(error) ? shortUnreachable() : "Could not load points. Tap to retry.",
        Date.now(),
      );
      render();
      return;
    }
  }
  if (state.loadingThreadId === item.threadId && request === openEpoch) {
    state = deckFailed(state, "Still building. Tap to retry.", Date.now());
    render();
  }
}

async function startRecording() {
  if (state.recordingStartedAt === null) return;
  recorder.start();
  silence.reset();
  ++voiceEpoch;
  clearTimeout(sampleVoiceTimer);
  if (threadSample && (state.screen === "sentence" || state.screen === "message")) {
    sampleVoiceTimer = setTimeout(() => void stopRecording(), 1_550);
  }
  console.info(`[pinpoint] recording point=${focusedPoint(state)?.id ?? "none"}`);
  const ok = threadSample && (state.screen === "sentence" || state.screen === "message") ? true : await hardware?.mic(true);
  if (ok === false) {
    recorder.stop();
    state = recordingFailed(state, "Mic unavailable. Tap to retry.", Date.now());
    render();
  }
}

function discardRecording() {
  ++voiceEpoch;
  clearTimeout(sampleVoiceTimer);
  recorder.stop();
  void hardware?.mic(false);
  console.info("[pinpoint] recording discarded");
}

async function archiveFinishedVoice(original: State, captured: State, key: Promise<string | null>, scope: string | null) {
  const deck = original.deck;
  if (!deck) return;
  const draft = draftFor(captured, Date.now());
  const changed = draft?.notes.filter(note => !original.notes.includes(note));
  if (!draft || !changed?.length) return;
  const location = await key;
  const local = journalScope === scope ? state.olderDrafts[deck.threadId] ?? [] : [];
  const disk = location ? readNoteHistory(location) : [];
  const history = [...new Map([...disk, ...local].map(item => [JSON.stringify(item), item])).values(),
    { sourceMessageId: draft.sourceMessageId, sourceVersion: draft.sourceVersion, notes: changed, seen: [] }];
  if (location) storeNoteHistory(location, history);
  if (journalScope !== scope) return; // Kept only in its original workspace, never in the newly paired desk.
  state = { ...state, olderDrafts: { ...state.olderDrafts, [deck.threadId]: history } };
  state = setFlash(state, "Note kept on the older version.", Date.now(), 6_000);
}

async function stopRecording() {
  if (state.recordingStartedAt === null) return;
  ++voiceInFlight;
  try {
    clearTimeout(sampleVoiceTimer);
    const pcm = recorder.stop();
    const original = state;
    const surfaceEpoch = reviewSurfaceEpoch;
    const noteScope = original.deck ? historyKey(original.deck.threadId) : Promise.resolve(null);
    const originalJournalScope = journalScope;
    if (state.screen === "sentence" || state.screen === "message") {
      const epoch = voiceEpoch;
      const recordingState = state;
      const threadId = state.message?.threadId ?? state.deck?.threadId;
      const sentence = state.reading?.selected;
      const intent = state.message?.input.intent;
      const purpose = intent === "steer" || intent === "reply" ? intent : "note";
      state = { ...state, recordingStartedAt: null, transcribing: true, flash: null };
      render();
      try {
        if (!threadSample) await hardware?.mic(false);
        const { text } = await api.voice(pcm, threadId ? { threadId, pointId: sentence?.pointId } : undefined, purpose);
        const target = state.transcribing && epoch === voiceEpoch && state.screen === recordingState.screen &&
          (purpose === "note" ? state.deck?.threadId === recordingState.deck?.threadId && state.deck && recordingState.deck &&
            sameSource(state.deck, recordingState.deck) &&
            state.reading?.selected?.pointId === sentence?.pointId && state.reading?.selected?.quote === sentence?.quote
            : state.message?.requestKey === recordingState.message?.requestKey);
        if (!target) {
          if (purpose === "note") await archiveFinishedVoice(recordingState, applySentenceVoice({
            ...recordingState, recordingStartedAt: null, transcribing: true, draftCheckFailed: false }, text, Date.now()), noteScope, originalJournalScope);
          render();
          return;
        }
        const before = state;
        state = purpose === "note" ? applySentenceVoice(state, text, Date.now()) :
          messageHeard(state, text, Date.now(), surfaceEpoch === reviewSurfaceEpoch && surfaceVisible());
        if (state.pendingEdit) await applyPendingEdit();
        else maybePersist(before, state);
      } catch {
        if (epoch !== voiceEpoch || !state.transcribing) return;
        state = setFlash(state.screen === "message" ? closeMessage(state) : { ...state, transcribing: false }, "Voice failed. Try again.", Date.now());
      }
      render();
      return;
    }
    const asking = state.asking;
    const tasking = state.task?.phase === "recording";
    const point = asking || tasking ? undefined : focusedPoint(state);
    const threadId = state.deck?.threadId;
    state = endRecording(state);
    // No silent waits: transcription can take a moment on the live server.
    state = tasking
      ? beginTaskTranscribing(state)
      : asking
        ? beginAskLoading(state)
        : setFlash({ ...state, transcribing: true }, "Working...", Date.now(), 60_000);
    render();
    await hardware?.mic(false);
    console.info(`[pinpoint] voice pcm-bytes=${pcm.length}${asking ? " ask" : tasking ? " task" : ""}`);
    const before = state;
    try {
      const purpose = tasking ? "task" : asking ? "ask" : "note";
      const { text, verdict } = await api.voice(
        pcm,
        point && threadId ? { threadId, pointId: point.id } : threadId ? { threadId } : undefined,
        purpose,
      );
      if (tasking) {
        // A double-tap while transcribing cancelled the task; drop the late words.
        if (state.task?.phase !== "transcribing") return;
        state = taskHeard(state, text, Date.now());
        console.info("[pinpoint] task transcript ready");
        render();
        return;
      }
      if (asking) {
        await answerQuestion(threadId, text);
        return;
      }
      if (!state.deck || !original.deck || state.deck.threadId !== original.deck.threadId || !sameSource(state.deck, original.deck) ||
          focusedPoint(state)?.id !== point?.id || state.screen !== original.screen) {
        state = { ...state, transcribing: false };
        await archiveFinishedVoice(original, applyVoice(original, text, Date.now(), verdict), noteScope, originalJournalScope);
        render();
        return;
      }
      state = applyVoice({ ...state, transcribing: false }, text, Date.now(), verdict);
      if (!state.pendingEdit) maybePersist(before, state);
      if (state.pendingEdit) await applyPendingEdit();
      console.info(`[pinpoint] review-header="${pageFor(state, Date.now()).title}"`);
    } catch (error) {
      console.warn("[pinpoint] voice", error);
      const message = isNetworkFailure(error)
        ? (state.cloud ? "Can't reach Pinpoint Cloud. Try again." : "Can't reach the local server. Try again.")
        : "Voice failed. Try again.";
      if (tasking) {
        if (state.task?.phase === "transcribing") state = setFlash(cancelTask(state), message, Date.now());
      } else if (asking) {
        state = askFailed(state, message, Date.now());
      } else {
        state = setFlash(state, message, Date.now());
      }
    }
    render();
  } finally {
    --voiceInFlight;
    updateDesk();
  }
}

/** The spoken question goes to POST /api/ask; its answer stays above the review. */
async function answerQuestion(threadId: string | undefined, question: string) {
  // A double-tap while "Looking..." dismissed the question; a late answer must not reopen it.
  if (!state.askLoading || state.deck?.threadId !== threadId) return;
  if (!threadId || !api.ask) {
    state = askFailed(state, "Ask is not available here.", Date.now());
    render();
    return;
  }
  try {
    const result = await api.ask(threadId, question);
    if (!state.askLoading) return;
    state = applyAsk(state, question, result);
    console.info(`[pinpoint] ask ok=${result.ok} point=${result.pointId ?? "none"} text="${question}"`);
  } catch (error) {
    console.warn("[pinpoint] ask", error);
    if (!state.askLoading) return;
    state = askFailed(
      state,
      isNetworkFailure(error)
        ? state.cloud
          ? "Can't reach Pinpoint Cloud. Try again."
          : "Can't reach the local server. Try again."
        : "Ask failed. Try again.",
      Date.now(),
    );
  }
  render();
}

/** One tap on "Start": POST /api/task, then say which agent took it. */
async function startTask() {
  const task = state.task;
  const text = task?.text;
  const destination = api;
  if (!text) return;
  if (!destination.task) {
    state = taskFailed(state, "New task is not available here.");
    render();
    return;
  }
  const record: WriteRecord = { kind: "task", requestKey: newDeviceId(), text };
  const scope = journalScope;
  const surface = reviewSurfaceEpoch;
  const stillHere = () => state.screen === "task" && state.task === task;
  let dispatched = false;
  const ready = () => surface === reviewSurfaceEpoch && surfaceVisible() && stillHere();
  const dispatchNow = () => { if (!ready()) return false; dispatched = true; return true; };
  ownWrites.add(record.requestKey);
  try {
    const reservation = await reserveWriteAcrossScreens(scope, record);
    if (!ready()) {
      if (reservation === "reserved") await settleWriteAcrossScreens(scope, record);
      if (stillHere()) state = taskFailed(state, "Nothing sent.");
    } else if (reservation !== "reserved") {
      state = taskFailed(state, reservation === "duplicate" ? unconfirmedNotice() : WRITE_STORAGE_FAILED, true);
    } else {
      if (destination.mode === "demo") dispatchNow();
      const result = await destination.task(text, record.requestKey, dispatchNow);
      const failure = result?.ok === true && typeof result.threadId === "string" && result.threadId.trim() &&
        !isUncertainWriteCode((result as { code?: string }).code) ? undefined : writeFailure(result ?? {});
      await settleWriteAcrossScreens(scope, record, failure?.uncertain ? failure.notice : undefined);
      if (stillHere()) state = failure ? taskFailed(state, failure.notice, failure.uncertain) : applyTask(state, result, Date.now());
    }
  } catch (error) {
    const failure = dispatched ? writeFailure(writeIssue(error)) : { uncertain: false, notice: "Nothing sent." };
    await settleWriteAcrossScreens(scope, record, failure.uncertain ? failure.notice : undefined);
    if (stillHere()) state = taskFailed(state, failure.notice, failure.uncertain);
  } finally {
    ownWrites.delete(record.requestKey);
    render();
  }
}

/** "Started · Codex" has been up long enough; the inbox comes back by itself. */
function finishTask() {
  if (state.screen !== "task" || state.task?.phase !== "started") return;
  state = cancelTask(state);
  render();
  console.info(`[pinpoint] screen=inbox items=${state.inbox.length} after-task`);
  void loadInbox(true);
}

/** "Mark seen" on a "Since you looked" list: one tap, no countdown, back to the inbox. */
async function markSeen(threadId = state.deck?.threadId ?? state.pendingSend?.threadId) {
  if (!threadId || sendInFlight) return;
  sendInFlight = true;
  const record: WriteRecord = { kind: "seen", threadId, requestKey: newDeviceId() };
  const scope = journalScope;
  const surface = reviewSurfaceEpoch;
  const epoch = openEpoch;
  const { screen, deck, pendingSend } = state;
  const destination = api;
  const stillHere = () => openEpoch === epoch && state.screen === screen && state.deck === deck && state.pendingSend === pendingSend;
  const ready = () => surface === reviewSurfaceEpoch && surfaceVisible() && stillHere();
  let dispatched = false;
  let reserved = false;
  const stop = (notice: string) => {
    if (stillHere()) state = sendFailed({ ...state, pendingSend: null }, notice, Date.now());
  };
  const dispatchNow = () => { if (!ready()) return false; dispatched = true; return true; };
  ownWrites.add(record.requestKey);
  try {
    let input: ReviewSendInput | undefined;
    if (!state.demo && state.workspace !== "sample") {
      const fresh = await destination.getReview?.(threadId);
      if (!ready()) { stop("Nothing sent."); return; }
      if (!fresh || fresh.threadId !== threadId || !Array.isArray(fresh.notes) || fresh.notes.length ||
          !fresh.sourceVersion || !fresh.revision || (deck && !sameSource(deck, fresh))) {
        stop("Open updates again. Nothing sent.");
        return;
      }
      input = { sourceVersion: fresh.sourceVersion, revision: fresh.revision };
    }
    const reservation = await reserveWriteAcrossScreens(scope, record);
    reserved = reservation === "reserved";
    if (!ready()) {
      if (reserved) await settleWriteAcrossScreens(scope, record);
      stop("Nothing sent.");
      return;
    }
    if (!reserved) {
      stop(reservation === "duplicate" ? unconfirmedNotice() : WRITE_STORAGE_FAILED);
      return;
    }
    if (destination.mode === "demo") dispatchNow();
    const result = await destination.send(threadId, input, record.requestKey, dispatchNow);
    if (!result.ok || isUncertainWriteCode(result.code)) {
      const failure = writeFailure(result);
      await settleWriteAcrossScreens(scope, record, failure.uncertain ? failure.notice : undefined);
      stop(failure.notice);
      return;
    }
    await settleWriteAcrossScreens(scope, record);
    if (stillHere()) {
      state = setFlash(finishSend(state), "Marked seen", Date.now(), 2_500);
      void loadInbox(true);
    }
  } catch (error) {
    const issue = writeIssue(error);
    const failure = dispatched ? writeFailure(issue) : { uncertain: false,
      notice: knownSendError(issue) ?? "Couldn't check updates. Nothing sent." };
    if (reserved) await settleWriteAcrossScreens(scope, record, failure.uncertain ? failure.notice : undefined);
    stop(failure.notice);
  } finally {
    ownWrites.delete(record.requestKey);
    sendInFlight = false;
    render();
  }
}

/** Sample only: Everyday, Developer or Mixed. Remember it and reload the inbox from that story. */
async function choosePersona(persona: SamplePersona) {
  if (state.workspace !== "sample" || persona === state.persona || sendInFlight || state.sending) return;
  samplePoll++;
  api.setSample?.(persona);
  void setSamplePersona(persona);
  state = setPersona(state, persona);
  render();
  console.info(`[pinpoint] sample-persona=${persona}`);
  await loadInbox(false);
  state = setFlash(state, `Sample: ${persona}`, Date.now(), 2_500);
  render();
}

/**
 * A 'draft' point is fixed in place: POST the spoken note and show the returned
 * sentence at once. The note stays saved if the edit fails.
 */
async function applyPendingEdit() {
  const pending = state.pendingEdit;
  const draft = draftFor(state, Date.now());
  const deck = state.deck;
  if (!pending || !draft || !deck) return;
  const scope = journalScope;
  const id = keepReviewWords(draft);
  if (!id || !draft.sourceVersion) {
    const problem = id ? SEND_TEXT.update : PENDING_STORAGE_FAILED;
    state = applyEdit({ ...state, pendingReview: id ? "unsaved" : "storage" },
      { ok: false, pointId: pending.pointId, before: "", error: problem });
    return;
  }
  const epoch = openEpoch;
  const destination = api;
  const live = !state.demo && state.workspace !== "sample";
  const anchor = draft.notes.find(note => note.pointId === pending.pointId);
  if (!anchor?.quote) {
    state = applyEdit({ ...state, pendingReview: "unsaved" },
      { ok: false, pointId: pending.pointId, before: "", error: SEND_TEXT.editAgain });
    render();
    return;
  }
  flushReviewSave();
  const ticket = reviewRevisions.begin();
  render(); // Remove the previous replacement before making any network request.
  const applies = () => openEpoch === epoch && state.deck === deck && state.pendingEdit === pending && pendingReviewId === id;
  const write = savedWrites.then(async () => {
    if (!applies()) return;
    try {
      const saved = await destination.putReview(draft);
      verifyReviewSave(deck, draft, saved);
      if (live && !saved.revision) throw new ReviewCheckError("revision_missing");
      if (!applies()) return;
      const result = await destination.edit(pending.threadId, pending.pointId, pending.text, {
        ...pending.anchor, quote: anchor.quote, sourceMessageId: draft.sourceMessageId, sourceVersion: draft.sourceVersion });
      if (!applies()) return;
      if (!result || typeof result.ok !== "boolean") throw new ReviewCheckError("review_unreadable");
      if (result.pointId !== pending.pointId) throw new ReviewCheckError("notes_mismatch");
      const stale = !result.ok ? staleReviewNotice(result, state.reviewApp ?? undefined) : undefined;
      const problem = result.ok ? undefined : stale ?? knownSendError(result, state.reviewApp ?? undefined) ?? REVIEW_PROBLEM.save_failed;
      if (result.ok && result.after === undefined && result.method !== "delete") throw new ReviewCheckError("review_unreadable");
      if (result.ok && live && !result.revision) throw new ReviewCheckError("revision_missing");
      const edited = applyEdit(state, result.ok ? result : { ...result, error: problem });
      const receipt = result.ok ? { ...saved, revision: result.revision, notes: saved.notes.map(note =>
        note.pointId === result.pointId ? { ...note, after: result.after ?? "" } : note) } : undefined;
      if (receipt) verifyReviewSave(deck, draftFor(edited, Date.now())!, receipt);
      state = result.ok ? edited : { ...edited, pendingReview: "unsaved" };
      reviewRevisions.resolve(ticket, result.ok ? result.revision : undefined, problem, receipt, problem ? "save_failed" : undefined);
      if (receipt) finishSavingWords(scope, id);
      if (stale === SEND_TEXT.output) state = reviewChanged(state, stale, Date.now());
      console.info(`[pinpoint] edit result ok=${result.ok}`);
    } catch (error) {
      if (!applies()) return;
      const problem = saveProblem(error);
      reviewRevisions.resolve(ticket, undefined, problem, undefined, checkProblem(error));
      reviewDiagnostic(checkProblem(error));
      state = applyEdit({ ...state, pendingReview: "unsaved" }, { ok: false, pointId: pending.pointId, before: "", error: problem });
      if (problem === SEND_TEXT.output) state = reviewChanged(state, problem, Date.now());
    }
  });
  savedWrites = write;
  await write;
  render();
}

async function recoverPendingReview(discard: boolean) {
  const deck = state.deck;
  if (!deck || state.pendingEdit || state.pendingReview === "saving") return;
  if (discard) {
    if (pendingReviewId && !forgetPendingReview(journalScope, pendingReviewId)) {
      state = setFlash(state, "Couldn't discard local notes.", Date.now());
      render();
      return;
    }
    const drafts = { ...state.drafts };
    delete drafts[deck.threadId];
    state = { ...state, drafts, notes: [], pendingReview: undefined };
    pendingReviewId = undefined;
    await openThreadItem({ ...threadRow(deck.threadId), kind: "review" }, undefined, undefined, deck);
    return;
  }
  if (state.staleReview) return;
  if (state.reviewApp === "gmail") {
    const note = state.notes.filter(note => note.after === undefined).at(-1);
    if (!note?.text) return;
    state = { ...state, pendingEdit: { threadId: deck.threadId, pointId: note.pointId, text: note.text,
      anchor: { quote: note.quote, sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion } } };
    render();
    await applyPendingEdit();
  } else {
    maybePersist(state, state, true);
    flushReviewSave();
    render();
  }
}

async function sendReview() {
  const threadId = state.deck?.threadId ?? state.pendingSend?.threadId;
  if (!threadId || sendInFlight || state.sending) return;
  const app = state.reviewApp ?? state.pendingSend?.app;
  const gmailDeck = app === "gmail" ? state.deck : null;
  if (reviewSendUnconfirmed(state) || state.staleReview || (app === "gmail" && !gmailDeck)) return;
  const confirmation = confirmedReview;
  if (state.deck && (!confirmation || !validConfirmation(confirmation) || !surfaceVisible())) {
    state = sendFailed(state, "Review changed. Nothing sent.", Date.now());
    render();
    return;
  }
  const known = new Map<string, ThreadAttention>(
    state.inbox.map((item) => [item.threadId, item.attention]),
  );
  if (state.deck) known.set(state.deck.threadId, state.deck.attention);
  sendInFlight = true;
  const scope = journalScope;
  const destination = api;
  let dispatched = false;
  const sameAttempt = () => state.screen === "countdown" && state.deck === confirmation?.deck &&
    openEpoch === confirmation?.epoch && state.countdownStartedAt === confirmation?.started;
  const liveAttempt = () => sameAttempt() && confirmation === confirmedReview && !!confirmation &&
    surfaceVisible() && validConfirmation(confirmation);
  const dispatchNow = () => {
    if (!liveAttempt()) return false;
    dispatched = true;
    state = markSending(state);
    queueMicrotask(render);
    return true;
  };
  const record: WriteRecord | undefined = confirmation && { kind: "review", threadId, requestKey: confirmation.requestKey,
    input: confirmation.input, draft: confirmation.draft };
  if (record) ownWrites.add(record.requestKey);
  try {
    if (!record) {
      state = sendFailed(state, "Open the review first. Nothing sent.", Date.now());
      return;
    }
    const reservation = await reserveWriteAcrossScreens(scope, record);
    if (reservation === "reserved" && !liveAttempt()) {
      await settleWriteAcrossScreens(scope, record);
      return;
    }
    if (!liveAttempt()) return;
    if (reservation !== "reserved") {
      state = sendFailed(state, reservation === "duplicate" ? unconfirmedNotice(app) : WRITE_STORAGE_FAILED, Date.now());
      return;
    }
    if (destination.mode === "demo" && !dispatchNow()) {
      await settleWriteAcrossScreens(scope, record);
      return;
    }
    const result = await destination.send(threadId, record.input, record.requestKey, dispatchNow);
    if (!result.ok || isUncertainWriteCode(result.code)) {
      const failure = writeFailure(result, app);
      await settleWriteAcrossScreens(scope, record, failure.uncertain ? failure.notice : undefined);
      if (!sameAttempt()) return;
      const stale = !failure.uncertain ? staleReviewNotice(result, app ?? undefined) : undefined;
      state = stale ? reviewChanged(state, stale, Date.now()) : sendFailed(state, failure.notice, Date.now());
      return;
    }
    await settleWriteAcrossScreens(scope, record);
    if (!sameAttempt()) return;
    console.info(`[pinpoint] sent ${result.delivered} lines=${result.receipt?.lines.length ?? 0}`);
    if (state.decisionSend && state.reviewApp === "t3") {
      const drafts = { ...state.drafts };
      delete drafts[threadId];
      const notice = result.delivered === "sample" || state.demo ? "Sample: changes sent" : "Changes sent";
      state = openLive({ ...state, drafts, notes: [], decisionSend: false }, threadRow(threadId), notice);
    } else {
      state = showReceipt(state, result, Date.now());
      if (state.workspace === "sample") void pollSampleReply(known);
    }
  } catch (error) {
    if (!dispatched) {
      if (record) await settleWriteAcrossScreens(scope, record);
      if (liveAttempt()) state = sendFailed(state, "Couldn't connect. Nothing sent.", Date.now());
      return;
    }
    const issue = writeIssue(error);
    const failure = writeFailure(issue, app);
    if (record) await settleWriteAcrossScreens(scope, record, failure.uncertain ? failure.notice : undefined);
    if (!sameAttempt()) return;
    const stale = !failure.uncertain ? staleReviewNotice(issue, app ?? undefined) : undefined;
    state = stale ? reviewChanged(state, stale, Date.now()) : sendFailed(state, failure.notice, Date.now());
  } finally {
    if (record) ownWrites.delete(record.requestKey);
    sendInFlight = false;
    render();
  }
}

/** The sample agent replies about 5 s after a send; refresh quietly until it lands. */
async function pollSampleReply(known: Map<string, ThreadAttention>) {
  const run = ++samplePoll;
  for (let attempt = 0; attempt < SAMPLE_POLL_ATTEMPTS; attempt++) {
    await sleep(SAMPLE_POLL_MS);
    if (run !== samplePoll || state.workspace !== "sample") return;
    await loadInbox(true);
    if (run !== samplePoll) return;
    const reply = state.inbox.find((item) => {
      const before = known.get(item.threadId);
      return item.attention === "report" && before !== "report";
    });
    if (reply) {
      console.info(`[pinpoint] sample-reply=${reply.threadId}`);
      if (state.screen === "inbox") {
        state = setFlash(state, "Agent replied", Date.now(), 3_000);
        render();
      }
      return;
    }
  }
}

function finishSent() {
  if (state.screen !== "receipt") return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  state = finishSend(state);
  render();
  console.info(`[pinpoint] screen=inbox items=${state.inbox.length} focus=${state.inboxFocus}`);
  void loadInbox(true);
}

async function refreshCurrent() {
  if (sendInFlight || state.sending) return;
  if (state.staleReview) { await retryDeck(); return; }
  const deck = state.deck;
  if (!deck) {
    await retryDeck();
    return;
  }
  try {
    const result = await api.deck(deck.threadId);
    if ("pending" in result) {
      state = setFlash(state, "Still building points", Date.now(), 2_500);
    } else if (state.deck === deck && !sendInFlight && !state.sending) {
      const key = historyLocation?.threadId === deck.threadId ? historyLocation.key : undefined;
      const saved = state.reviewApp === "gmail" && key ? readGmailSendLock(key, result) : undefined;
      const locked = Boolean(saved);
      if (!sameSource(result, deck)) reviewRevisions.reset();
      state = locked && saved ? openDeck(collectDrafts(state, result, saved), result, false) : mergeDeck(state, result);
      state = setFlash(state, locked ? SEND_TEXT.gmailUncertain : "Refreshed", Date.now(), 2_000);
      console.info(`[pinpoint] refreshed points=${result.points.length}`);
    }
  } catch (error) {
    console.warn("[pinpoint] refresh", error);
    state = setFlash(state, "Refresh failed", Date.now(), 3_000);
  }
  render();
}

async function readOnPhone() {
  const deck = state.deck;
  const point = focusedPoint(state) ?? deck?.points[deck.points.length - 1];
  if (!deck || !point) return;
  if (state.workspace === "sample") {
    state = setFlash(state, "No phone link in sample workspace", Date.now(), 4_000);
    render();
    return;
  }
  try {
    const result = await api.phone(deck.threadId, point.id);
    if (result.link) console.info(`[pinpoint] phone-link=${result.link}`);
    state = setFlash(state, result.ok ? "Link ready on phone" : "Phone link failed", Date.now(), 3_000);
  } catch (error) {
    console.warn("[pinpoint] phone", error);
    state = setFlash(state, "Phone link failed", Date.now(), 3_000);
  }
  render();
}

/** Switch the glasses between the icon layer and words only; remembered for next time. */
async function toggleIcons() {
  if (!hardware) return;
  const on = !hardware.iconsOn();
  await setIconsPreference(on);
  await hardware.setIcons(on);
  state = setFlash(state, hardware.iconsOn() ? "Icons on" : "Words only", Date.now(), 2_500);
  render();
}

async function handleMenu(id: number) {
  const now = Date.now();
  if (now - lastMenuAt < 300) return;
  lastMenuAt = now;
  if (id === MENU.savePending || id === MENU.discardPending) {
    await recoverPendingReview(id === MENU.discardPending);
    return;
  }
  if (state.screen === "reader" || state.screen === "sentence" || state.screen === "decision" || state.screen === "source") {
    if (state.recordingStartedAt !== null || state.transcribing || state.pendingEdit) return;
    if (id === MENU.readDecide) state = showDecisions(state);
    else if (id === MENU.readOutline) state = showOutline(state);
    else if (id === MENU.readSource) state = showSource(state);
    else if (id === MENU.readAuto) state = toggleReading(state, now);
    else if (id === MENU.readInbox) { state = backToInbox(state); void loadInbox(true); }
    else if (id>=MENU.readPoint && id<MENU.readPoint+100) state=reviewReadingPoint(state,id-MENU.readPoint);
    else if (id===MENU.readRestart) state=startReading(state,true,now);
    else if ((id === MENU.readSlow || id === MENU.readNormal || id === MENU.readFast) && state.reading) {
      const wpm = id === MENU.readSlow ? 120 : id === MENU.readFast ? 180 : 150;
      state = { ...state, readingWpm: wpm };
      void setReadingPace(wpm);
      state = startReading(state, false, now);
    }
    render();return;
  }
  if (id===MENU.read && state.deck) {state=startReading(state,false,now);render();return;}
  if (id === MENU.icons) {
    await toggleIcons();
    return;
  }
  if (id === MENU.reset) {
    await resetSampleWorkspace();
    return;
  }
  const persona = personaForMenu(id);
  if (persona) {
    if (state.screen === "inbox") await choosePersona(persona);
    return;
  }
  if (state.screen === "inbox") {
    if (id === MENU.refresh) await loadInbox(false);
    if (id === MENU.agree) {
      const item = state.inbox[state.inboxFocus];
      if (item && canAgreeFromInbox(item, legacyReview)) {
        await openThreadItem(item);
      }
    }
    if (id === MENU.markSeen) {
      const item = state.inbox[state.inboxFocus];
      if (item?.kind === "catch-up") {
        state = startMarkSeen(state, item);
        render();
        await markSeen(item.threadId);
      }
    }
    if (id === MENU.newTask) {
      // The next sentence is the request; it stops by itself when you stop talking.
      state = beginTask(state, now);
      if (state.screen !== "task") return;
      render();
      console.info("[pinpoint] task-start");
      await startRecording();
    }
    return;
  }
  if (isCatchUp(state)) {
    if (id === MENU.markSeen && state.deck && !state.sending) {
      state = { ...state, sending: true };
      render();
      await markSeen();
    } else if (id === MENU.refresh) {
      await refreshCurrent();
    }
    return;
  }
  switch (id) {
    case 1:
      // "Send review" is the same undo countdown as the Send row.
      if (state.screen === "countdown") {
        state = cancelCountdown(state);
        render();
      } else {
        state = state.reviewApp === "gmail" ? showDecisions(startReading(state)) : startCountdown(state, Date.now());
        render();
      }
      break;
    case 2:
      await readOnPhone();
      break;
    case 3: {
      const before = state;
      state = clearNotes(state, Date.now());
      maybePersist(before, state);
      render();
      break;
    }
    case MENU.refresh:
      await refreshCurrent();
      break;
    case MENU.ask:
      // Ask: the same microphone as a note, but the words become a question.
      if (state.screen !== "review" || !state.deck || state.recordingStartedAt !== null) break;
      state = beginAsk(state, Date.now());
      render();
      console.info("[pinpoint] ask-start");
      await startRecording();
      break;
  }
}

async function resetSampleWorkspace() {
  if (state.workspace !== "sample" || resetInFlight || sendInFlight || state.sending) return;
  samplePoll++;
  resetInFlight = true;
  updatePhone();
  try {
    await api.resetSample();
    state = resetWorkspace(state);
    render();
    await loadInbox(false);
    state = setFlash(state, "Sample reset", Date.now(), 3_000);
    console.info("[pinpoint] sample-reset");
    render();
  } catch (error) {
    console.warn("[pinpoint] reset sample", error);
    state = setFlash(
      state,
      isNetworkFailure(error) ? shortUnreachable() : "Reset failed. Try again.",
      Date.now(),
    );
    render();
  } finally {
    resetInFlight = false;
    updatePhone();
  }
}

/** Drop an in-flight recording and say so; returns false when idle. */
function abortRecording(message: string): boolean {
  const { state: next, discard } = recordingOnSurface(state);
  if (!discard) return false;
  state = next;
  recorder.stop();
  void hardware?.mic(false);
  state = setFlash(state, message, Date.now(), 3_000);
  console.info("[pinpoint] recording aborted");
  return true;
}

function suspendThreadActions() {
  ++reviewSurfaceEpoch;
  livePoll.setKey(null);
  if (state.screen === "countdown" && !state.sending) state = cancelCountdown(state);
  // Audio that already finished has its own immutable transcription context.
}

function stopRecordingForBackground() {
  if (abortRecording("Recording stopped")) render();
}

function onForeground() {
  // Coming back from a lock or an overlay cancels any recording and closes the
  // microphone. It is never re-armed automatically; the user taps to start.
  if (abortRecording("Recording canceled")) render();
  void hardware?.mic(false);
  const now = Date.now();
  if (now - bootedAt < 2_500) return;
  if (now - lastForegroundRefresh < 1_500) return;
  lastForegroundRefresh = now;
  void loadInbox(state.offline ? false : true);
}

function emit(kind: "up" | "down" | "tap" | "double") {
  if (kind === "up" || kind === "down") handleInput({ kind });
  else if (kind === "tap") handleInput({ kind: "tap" });
  else handleInput({ kind: "double" });
}

el.up.addEventListener("click", () => emit("up"));
el.down.addEventListener("click", () => emit("down"));
el.tap.addEventListener("click", () => emit("tap"));
el.double.addEventListener("click", () => emit("double"));
el.wear.addEventListener("click", () => simulateWear(state.worn === false));
el.menuButton.addEventListener("click", () => {
  el.menu.hidden = !el.menu.hidden;
  if (!el.menu.hidden) { suspendThreadActions(); render(); renderMenu(); }
  else render();
});
el.resetSample.addEventListener("click", () => { void resetSampleWorkspace(); });
el.retry.addEventListener("click", () => { void loadInbox(false); });
el.iconsButton.addEventListener("click", () => { void toggleIcons(); });
el.deskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void connectDesk();
});
el.unpairDesk.addEventListener("click", () => { void disconnectDesk(); });

// SDK hosts report FOREGROUND_ENTER/EXIT; browsers and other hosts get this.
document.addEventListener("visibilitychange", () => {
  const wasHidden = pageBecameHidden;
  pageBecameHidden = document.visibilityState === "hidden";
  if (pageBecameHidden) {
    const stopped = suspendReading(state, Date.now());
    state = stopped.state;
    if (!wasHidden) visibilityResume = stopped.resume;
    suspendThreadActions();
    stopRecordingForBackground();
  } else {
    if (surfaceVisible()) state = resumeReading(state, visibilityResume, Date.now());
    visibilityResume = undefined;
    onForeground();
  }
  render();
});

window.addEventListener("pagehide", () => {
  pageBecameHidden = true;
  clearTimeout(tapTimer);
  clearTimeout(clockTimer);
  state = pauseReading(state);
  suspendThreadActions();
  abortRecording("Recording stopped");
});
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  pageBecameHidden = false;
  render();
});

function renderMenu() {
  clearTimeout(tapTimer);
  tapTimer = undefined;
  const wasPlaying = state.reading?.reader.playing;
  state = pauseReading(state);
  if (wasPlaying) render();
  livePoll.setKey(null);
  const page = livePage();
  el.menuItems.replaceChildren();
  for (const item of page.menu) {
    const button = document.createElement("button");
    button.type = "button";
    const icon = MENU_ICON[item.id];
    if (icon) button.append(iconNode(icon, 16));
    button.append(document.createTextNode(item.label));
    button.addEventListener("click", () => {
      el.menu.hidden = true;
      void handleMenu(item.id);
    });
    el.menuItems.append(button);
  }
  if (page.menu.length === 0) {
    const empty = document.createElement("span");
    empty.textContent = "This screen has no menu items.";
    el.menuItems.append(empty);
  }
}

/** The shortcuts that are hold-menu entries: Gmail's e, c and /, and refresh. Only fire when the screen offers them. */
function runShortcut(shortcut: "agree" | "ask" | "newTask" | "refresh") {
  const id = { agree: MENU.agree, ask: MENU.ask, newTask: MENU.newTask, refresh: MENU.refresh }[shortcut];
  if (livePage().menu.some((entry) => entry.id === id)) void handleMenu(id);
}

// One key map for every surface (shared/controls.ts): j/k and the arrows move, Enter/o open, Esc/u/Backspace
// go back, h/m hold, e agrees, c starts a task, / asks, r refreshes.
window.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  // A focused button keeps its own Enter; typing in a field is never a shortcut.
  if (target instanceof HTMLButtonElement || target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
  if (event.key === "w" || event.key === "W") {
    simulateWear(state.worn === false);
    event.preventDefault();
    return;
  }
  const action = keyAction(event.key);
  if (!action) return;
  if (action.kind === "shortcut") runShortcut(action.shortcut);
  else if (action.gesture === "hold") {
    el.menu.hidden = !el.menu.hidden;
    if (!el.menu.hidden) { suspendThreadActions(); render(); renderMenu(); }
    else render();
  } else if (el.menu.hidden) emit(action.gesture);
  event.preventDefault();
});

/** Static icons in the page markup: `<span class="ico" data-icon="tap">`. */
function hydrateIcons() {
  document.querySelectorAll<HTMLElement>("[data-icon]").forEach((node) => {
    const id = node.dataset.icon ?? "";
    if (isIconId(id)) node.innerHTML = iconSvg(id as IconId, node.closest(".gestures") && !node.closest(".does") ? 30 : 20);
  });
  el.keys.replaceChildren();
  for (const entry of SHORTCUT_LEGEND) {
    const item = document.createElement("li");
    item.title = entry.name;
    item.setAttribute("aria-label", `${entry.key}: ${entry.name}`);
    const key = document.createElement("kbd");
    key.textContent = entry.key;
    const name = document.createElement("span");
    name.textContent = entry.name;
    item.append(key, iconNode(entry.icon, 16, "cool"), name);
    el.keys.append(item);
  }
}
hydrateIcons();

render();

if (DEVICE_BUILD) el.modeLink.hidden = true;

void getIconsPreference().then((icons) => connectEven(
  livePage,
  input => handleInput(input, true),
  (message) => setText(el.host, message),
  { icons, rasterize: rasterizeImage },
)).then((connected) => {
  hardware = connected;
  render();
}).catch((error) => {
  console.info("[pinpoint] glasses host unavailable", error);
  setText(el.host, "Browser preview · no glasses host");
});

void boot();

window.addEventListener("storage", event => {
  if (event.key === journalScope) render();
});
