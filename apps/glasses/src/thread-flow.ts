import { gmailRecipientLines } from "./review-confirmation";
import { sameSource, versionOf } from "./versions";
import { knownSendError, planModeNotice, SEND_TEXT, unconfirmedNotice, writeFailure } from "./send-errors";
import type { Deck, InboxItem, ThreadIntent, ThreadLive, ThreadMessageInput, ThreadMessageResult } from "../../../shared/contract";
import { COUNTDOWN_MS, backToInbox, reviewSendUnconfirmed, setFlash, startCountdown, startReview, type PressResult, type State } from "./model";
import { pauseReading, showSource, startReading, toggleReading } from "./reading-flow";
import { newDeviceId } from "./device";
import { readerPage } from "./reader";
import { paginateMarkdown } from "./reader-markdown";

export type DecisionId = "changes" | "approve" | "reply" | "again" | "source" | "older" | "fresh";
export interface Decision { id: DecisionId; label: string }

/** This only orders Reply/Approve. It must never decide whether an answer can be approved. */
function proposesWork(deck: Deck): boolean {
  if (deck.attention === "plan") return true;
  let fence: string | undefined;
  for (const line of (deck.sourceText ?? "").split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (mark) {
      if (!fence) fence = mark[1]!;
      else if (mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && !mark[2]!.trim()) fence = undefined;
      continue;
    }
    if (fence || /^\s*>/.test(line)) continue;
    const words = line.trim().replace(/^(?:#{1,6}|[-*+])\s+/, "").replace(/[*_]+/g, "").trim();
    if (/^(?:(?:I|we) (?:propose|recommend|suggest)\b|(?:I|we)(?:['’]d| would) (?:add|change|update|remove|replace|keep|start|move|split|create|use|run|test|fix)\b|(?:proposal|recommendation)\s*:|proposed (?:plan|approach|changes?|implementation)\b)/i.test(words)) return true;
  }
  return false;
}

export function decisionsFor(state: State): Decision[] {
  const { deck, reading } = state;
  if (!deck || !reading || state.reviewKind === "catch-up") return [];
  if (state.staleReview) return [{ id: "fresh", label: "Open new output" }];
  const t3 = state.reviewApp === "t3";
  const source = reading.full ? deck.sourceText : deck.points.map(point => point.quote).join("\n\n");
  const version = Boolean(versionOf(deck) && deck.sourceMessageId && reading.threadId === deck.threadId &&
    sameSource(deck, reading) && reading.reader.document.source === source);
  const notes = state.notes.length;
  const checkedNotes = !state.draftCheckFailed && !reviewSendUnconfirmed(state) &&
    state.pendingReview !== "unsaved" && state.pendingReview !== "storage";
  const live = state.live?.snapshot;
  const target = state.inbox.find(item => item.threadId === deck.threadId);
  const busy = target?.kind === "working" || target?.kind === "catch-up" ||
    (live?.threadId === deck.threadId && live.state === "working");
  const assistantAnswer = deck.attention === "plan" || deck.attention === "report";
  const approve = !state.uncertainApproval && t3 && assistantAnswer && !busy && version && !notes && checkedNotes && !olderNotes(state);
  const propose = approve && proposesWork(deck);
  const approval: Decision = { id: "approve", label: "Approve: go ahead" };
  const actions: Decision[] = [];
  if (checkedNotes) {
    if (state.reviewApp === "gmail" && gmailRecipientLines(deck.recipient).length && (!notes || version) && !unappliedMailChange(state)) {
      actions.push({ id: "changes", label: notes ? "Send edited email" : "Send email" });
    } else if (state.reviewApp === "notion" && (!notes || version)) {
      actions.push({ id: "changes", label: notes ? `Post ${notes} ${notes === 1 ? "comment" : "comments"}` : "Mark page approved" });
    } else if (t3 && notes && version) {
      actions.push({ id: "changes", label: `Send ${notes} ${notes === 1 ? "change" : "changes"}` });
    }
  }
  if (propose) actions.push(approval);
  if (t3) actions.push({ id: "reply", label: "Reply" });
  if (approve && !propose) actions.push(approval);
  actions.push({ id: "again", label: "Read again" });
  if (olderNotes(state)) actions.push({ id: "older", label: "Earlier notes" });
  if (readerPage(reading.reader)?.detail === "source") actions.push({ id: "source", label: "Show full text" });
  return actions;
}

export function unappliedMailChange(state: State): boolean {
  return state.reviewApp === "gmail" && state.notes.some(note => note.after === undefined);
}

export function olderNotes(state: State): boolean {
  return Boolean(state.deck && state.olderDrafts[state.deck.threadId]?.some(draft => draft.notes.length));
}

export function earlierNotePages(state: State): string[] {
  if (!state.deck) return [];
  const older = state.olderDrafts[state.deck.threadId] ?? [];
  const words = older.flatMap(draft => draft.notes.map(note =>
    `${draft.pending ? "Not saved yet\n" : ""}You said: ${note.text ?? note.option ?? "Note"}${note.quote ? "\nOn: " + note.quote : ""}`)).join("\n\n");
  return paginateMarkdown(words, { maxPx: 520, maxLines: 5, maxChars: 60 }, true).pages.map(page => page.displayText);
}

export interface LiveView {
  snapshot: ThreadLive;
  /** Version that was current before this run; never call it a new reply. */
  baseline?: string;
  reply: Deck | null;
  confirmed: boolean;
  notice: string | null;
  error: string | null;
  sample: boolean;
}

export interface MessageView {
  threadId: string;
  requestKey: string;
  input: ThreadMessageInput;
  returnTo: "decision" | "live";
  stage: "voice" | "read" | "countdown" | "finished" | "undo" | "error";
  attempts: number;
  pages: string[];
  pageIndex: number;
  error?: string;
}

export function openLive(state: State, item: InboxItem, notice: string | null = null, baseline?: string): State {
  const sameThread = state.reviewThreadId === item.threadId;
  const reviewed = sameThread ? state.deck?.sourceMessageId : undefined;
  const next = sameThread ? state : startReview(state, item);
  return {
    ...pauseReading(next), screen: "live", loadingThreadId: null, sending: false, sent: false, countdownStartedAt: null,
    message: null, transcribing: false, recordingStartedAt: null, pendingSend: null, flash: null,
    live: {
      snapshot: { threadId: item.threadId, title: item.title, state: "working", runId: item.runId,
        startedAt: item.startedAt, updatedAt: item.updatedAt, progress: [] },
      baseline: baseline ?? reviewed,
      reply: null, confirmed: !notice && item.kind === "working" && Boolean(item.runId), notice, error: null, sample: state.demo || state.workspace === "sample",
    },
  };
}

export function acceptLive(state: State, snapshot: ThreadLive): State {
  const view = state.live;
  if (!view || state.screen !== "live" || snapshot.threadId !== view.snapshot.threadId) return state;
  const baseline = view.baseline ??
    (snapshot.state === "working" ? snapshot.latestMessageId : undefined);
  const reply = snapshot.state !== "working" && view.reply?.sourceMessageId === snapshot.latestMessageId ? view.reply : null;
  return { ...state, live: { ...view, snapshot, baseline, reply, confirmed: true, error: null } };
}

export function newReplyId(view: LiveView): string | undefined {
  const live = view.snapshot;
  return live.state !== "working" && live.latestMessageId !== view.baseline ? live.latestMessageId : undefined;
}

export function attachReply(state: State, deck: Deck): State {
  const view = state.live;
  if (state.screen !== "live" || !view || deck.threadId !== view.snapshot.threadId || deck.sourceMessageId !== newReplyId(view)) return state;
  return { ...state, live: { ...view, reply: deck } };
}

export function deliveryWords(result: ThreadMessageResult, intent?: ThreadIntent): string {
  const mode = { started: "Started", queued: "Queued next", steered: "Steered" } as const;
  if (!result.mode) return SEND_TEXT.acceptedNoMode;
  const words = result.mode === "started" && intent === "steer"
    ? "Run had ended. Sent as a new message"
    : (result.mode ? mode[result.mode] : undefined) ?? SEND_TEXT.acceptedNoMode;
  return result.delivered === "sample" ? `Sample: ${words}` : words;
}

export function elapsedLabel(startedAt: string | undefined, now: number): string {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  if (!Number.isFinite(start)) return "";
  const seconds = Math.max(0, Math.floor((now - start) / 1_000));
  return seconds > 59 ? `${Math.floor(seconds / 60)} min` : `${seconds} sec`;
}

export function decisionPress(state: State, now: number, choice = decisionsFor(state)[state.decisionFocus]?.id): PressResult {
  if (!decisionsFor(state).some(action => action.id === choice)) return { state };
  switch (choice) {
    case "fresh": return { state, effect: { type: "retry-deck" } };
    case "again": return { state: startReading(state, true, now) };
    case "source": return { state: showSource(state) };
    case "older": return { state: { ...state, screen: "older-notes", historyPage: 0 } };
    case "changes": return { state: { ...startCountdown(state, now), decisionSend: true } };
    case "reply": return beginMessage(state, { intent: "reply" }, now);
    case "approve": return beginMessage(state, { intent: "approve", expectedMessageId: state.reading!.sourceMessageId, expectedSourceVersion: state.reading!.sourceVersion }, now);
    default: return { state };
  }
}

export function livePress(state: State, now: number): PressResult {
  const view = state.live;
  if (!view) return { state };
  if (view.reply) return { state, effect: { type: "read-reply", deck: view.reply } };
  if (view.confirmed && view.snapshot.state === "working" && view.snapshot.runId && !view.error) {
    return beginMessage(state, { intent: "steer", expectedRunId: view.snapshot.runId }, now);
  }
  return { state };
}

function beginMessage(state: State, input: ThreadMessageInput, now: number): PressResult {
  const threadId = input.intent === "steer" ? state.live?.snapshot.threadId : state.deck?.threadId;
  if (!threadId || state.sending || state.worn === false) return { state };
  const voice = input.intent !== "approve";
  const message: MessageView = { threadId, requestKey: newDeviceId(), input, returnTo: input.intent === "steer" ? "live" : "decision",
    stage: voice ? "voice" : "countdown", attempts: 0, pageIndex: 0, pages: [] };
  return {
    state: { ...pauseReading(state), message, screen: voice ? "message" : "countdown",
      recordingStartedAt: voice ? now : null, countdownStartedAt: voice ? null : now, flash: null },
    effect: voice ? { type: "record-start" } : undefined,
  };
}

export function messageHeard(state: State, text: string, now: number, autoCountdown = true): State {
  const message = state.message;
  if (!message || message.stage !== "voice" || !state.transcribing) return state;
  if (!text.trim()) return setFlash(closeMessage(state), "Didn't catch that. Try again.", now);
  const document = paginateMarkdown(text, { maxPx: 520, maxLines: 5, maxChars: 56 }, true);
  const pages = document.pages.map(page => page.displayText);
  // A long transcript gets a deliberate page review, never a countdown before it can be read.
  const short = autoCountdown && pages.length <= 1 && text.trim().split(/\s+/).length <= 18;
  return { ...state, transcribing: false, screen: short ? "countdown" : "message", countdownStartedAt: short ? now : null,
    message: { ...message, input: { ...message.input, text }, stage: short ? "countdown" : "read", pages } };
}

export function messagePress(state: State, now: number): PressResult {
  const message = state.message;
  if (!message || state.transcribing) return { state };
  if (state.recordingStartedAt !== null) return { state, effect: { type: "record-stop" } };
  if (state.worn === false) return { state };
  if (message.stage === "read" && message.pageIndex < message.pages.length - 1) {
    return { state: { ...state, message: { ...message, pageIndex: message.pageIndex + 1 } } };
  }
  if (message.stage === "finished" && message.pageIndex < message.pages.length - 1) {
    return { state: { ...state, message: { ...message, pageIndex: message.pageIndex + 1 } } };
  }
  if (message.stage === "read" || message.stage === "finished" || message.stage === "undo") {
    const input = message.stage === "finished" ? { intent: "reply" as const, text: message.input.text } : message.input;
    return { state: { ...state, screen: "countdown", countdownStartedAt: now, message: { ...message, input, requestKey: message.stage === "finished" ? newDeviceId() : message.requestKey, attempts: message.stage === "finished" ? 0 : message.attempts, stage: "countdown" } } };
  }
  return { state };
}

export function undoMessage(state: State): State {
  const message = state.message;
  if (!message) return state;
  if (!message.input.text && !message.attempts) return closeMessage(state);
  // Keep voice after Undo. For a steer, a later send still has to match the run on the countdown.
  return { ...state, screen: "message", countdownStartedAt: null, sending: false,
    message: { ...message, stage: "undo", pageIndex: Math.max(0, message.pages.length - 1) } };
}

export function closeMessage(state: State): State {
  const message = state.message;
  if (!message) return state;
  return { ...state, screen: message.returnTo, message: null, transcribing: false, recordingStartedAt: null,
    countdownStartedAt: null, sending: false, flash: null };
}

export function applyMessageFailure(state: State, result: ThreadMessageResult, _now: number): State {
  const message = state.message;
  if (!message) return state;
  const finished = result.code === "run_finished" && message.input.intent === "steer";
  const error = (message.input.intent === "approve" ? planModeNotice(result) : undefined) ?? knownSendError(result, "t3") ?? (finished ? "Run finished. Nothing sent." :
    result.code === "unsupported" && message.input.intent === "steer" ? SEND_TEXT.steer :
    result.code === "not_allowed" || result.code === "unsupported" ? "Not allowed here. Nothing sent." :
    result.ok ? SEND_TEXT.acceptedNoMode : writeFailure(result, "t3").notice);
  return { ...state, screen: "message", sending: false, countdownStartedAt: null,
    message: { ...message, stage: finished ? "finished" : "error", pageIndex: 0, error } };
}

export function messageNetworkFailure(state: State): State {
  const message = state.message;
  if (!message) return state;
  return { ...state, screen: "message", sending: false, countdownStartedAt: null,
    message: { ...message, stage: "error", pageIndex: 0, error: unconfirmedNotice("t3") } };
}

export function allowMessageSend(state: State, now: number): boolean {
  const message = state.message;
  if (state.screen !== "countdown" || state.sending || message?.stage !== "countdown" ||
    state.countdownStartedAt === null || now - state.countdownStartedAt < COUNTDOWN_MS) return false;
  if (message.input.intent !== "approve") return Boolean(message.input.text?.trim());
  return decisionsFor(state).some(action => action.id === "approve") && message.input.expectedMessageId === state.reading?.sourceMessageId &&
    Boolean(message.input.expectedSourceVersion) && message.input.expectedSourceVersion === state.reading?.sourceVersion;
}

export function moveThreadFlow(state: State, delta: number): State {
  if (state.screen === "older-notes") {
    const last = Math.max(0, earlierNotePages(state).length - 1);
    return { ...state, historyPage: Math.max(0, Math.min(last, state.historyPage + delta)) };
  }
  if (state.screen === "decision") {
    const last = Math.max(0, decisionsFor(state).length - 1);
    return { ...state, decisionFocus: Math.max(0, Math.min(last, state.decisionFocus + delta)) };
  }
  if (state.screen === "message" && state.message && state.message.pages.length > 1) {
    return { ...state, message: { ...state.message, pageIndex: Math.max(0, Math.min(state.message.pages.length - 1, state.message.pageIndex + delta)) } };
  }
  return state;
}

export function backFromThreadFlow(state: State, now: number): State {
  switch (state.screen) {
    case "live": return backToInbox(state);
    case "message": return closeMessage(state);
    case "older-notes": return { ...state, screen: "decision" };
    case "decision":
      return state.reading?.reader.atEnd ? startReading(state, false) : toggleReading(startReading(state, false), now);
    default: return state;
  }
}
