import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentStatus,
  AskResult,
  Deck,
  EditResult,
  Health,
  InboxItem,
  InboxResponse,
  TaskResult,
  Note,
  PreviewResult,
  ReviewDraft,
  SendResult,
  ThreadLive,
  ThreadMessageInput,
  ThreadMessageResult,
} from '../../../../shared/contract.js';
import { sortInbox } from '../../../../shared/inbox-order.js';
import {
  CATCH_UP_ID,
  CATCH_UP_TITLE,
  CatchUpService,
  SeenTracker,
  createT3CatchUpProvider,
  buildCatchUp,
  type CatchUp,
  type CatchUpProvider,
} from './activity.js';
import { askOutput } from './ask.js';
import { formatNeedsSummary } from './evidence.js';
import { normalizeTaskText, taskTitle } from './task.js';
import { composeReview } from './composer.js';
import { isFreeSentence, requirePlainSentence, requireSentence } from './sentences.js';
import { messageFailure, stableUuid, validRequestKey } from './thread-message.js';
import { configureDeskRedaction, containsPrivateText, hasPinpointMask, redactDisplayText, redactPublic, redactSecrets, redactSourceText } from './redact.js';
import { bindNotes, deckBinding, requireDeckSource, reviewChanged, REVIEW_CHANGED, reviewDispatch, ShownReviewDecks, verifySavedNotes } from './review-binding.js';
import { sourceVersion } from './source-version.js';
import type { DeckStore } from './decks.js';
import { publicDeck } from './decks.js';
import type { Env } from './env.js';
import { HttpError, ReviewNotSentError, errorMessage } from './errors.js';
import { InboxService, type DeckLookup } from './inbox.js';
import { noteSchema } from './schemas.js';
import { emptyDraft, mergeDraft, normalizeDraft } from './reviews.js';
import type { ReviewStore } from './reviews.js';
import { RevisionTracker } from './revisions.js';
import type { Splitter } from './splitter/types.js';
import { runOpencode } from './splitter/opencode.js';
import { GMAIL_CHANGED } from '../connectors/gmail.js';
import type { LlmConnector, NotesConnector } from '../connectors/types.js';
import type { SentenceRewrite } from './edit.js';
import type { AppId } from '../../../../shared/contract.js';
import type { AttentionSource, AttentionThread, TelegramNotifier, T3Client } from './types.js';
import type { VoiceHint, VoiceTranscriber } from '../voice/service.js';
import { verdictForTranscript } from '../voice/verdict.js';
import { MessageJournal } from '../t3/message-replay.js';
import { T3ReviewSource } from '../sources/t3.js';
import type { ReviewSource, SourceDelivery } from '../sources/types.js';

export interface ServiceDeps {
  env: Env;
  t3: T3Client;
  t3Live: boolean;
  telegram: TelegramNotifier;
  splitter: Splitter;
  decks: DeckStore;
  reviews: ReviewStore;
  /** What the user last reviewed per thread (for "changed since you looked"). Default: in memory. */
  revisions?: RevisionTracker;
  /** Which agent updates each device has seen. Default: persisted on the desk, in memory in demo. */
  seen?: SeenTracker;
  /** Test hook: where "Since you looked" lines come from. Default: T3 thread activity. */
  catchUpProvider?: CatchUpProvider;
  voice: VoiceTranscriber;
  /** DeepSeek (or the opencode fallback) for Ask and the one-sentence edit. */
  llm?: LlmConnector;
  /** Optional Notion search for evidence-backed flags on desk threads. */
  notes?: NotesConnector;
  precomputed?: Map<string, Deck>;
  /** Every configured review source. Default: T3 only (keeps demo/tests unchanged). */
  sources?: ReviewSource[];
  /** Test hook for the one-sentence LLM fallback; live defaults to the review model. */
  editLlm?: SentenceRewrite;
}

interface DraftInput {
  sourceMessageId?: string;
  sourceVersion?: string;
  notes?: ReviewDraft['notes'];
  seen?: string[];
}

type PhoneReview = { requestKey?: string; sourceVersion?: string };
type ReviewSendOptions = PhoneReview & {
  via?: 'g2' | 'telegram';
  deviceId?: string;
  revision?: string;
  confirmedBinding?: string;
  action?: { kind: 'answer'; pointId: string; option: string } | { kind: 'approve' | 'agree' };
};

/** Advertised only by a desk that enforces versioned writes and durable review sends. */
export const REVIEW_WRITE_SAFETY_VERSION = 1;

interface ReviewSendJournal {
  answerCommandId: string;
  claim(draft: ReviewDraft, deck: Deck, detail: AttentionSource, message: string): Promise<SendResult | undefined>;
  finish(result: SendResult, release: boolean): SendResult;
  unknown: SendResult;
}

const REVIEW_UPDATE = 'Update Pinpoint on your glasses';
const reviewUpdate = () => new HttpError(409, REVIEW_UPDATE, 'client_update_required');
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Saved reviews have a generation that changes on every successful write.
// Without a saved review, derive a stable read-only revision for the current
// source. Legacy saved notes get a digest of their exact existing contents.
const reviewRevision = (draft: ReviewDraft) => draft.revision ?? digest([
  draft.threadId, draft.sourceMessageId, draft.sourceVersion,
  draft.notes.length ? [draft.deckBinding, draft.updatedAt, draft.notes] : 'empty-review',
]);
const phoneRevision = (threadId: string, version: string, action: NonNullable<ReviewSendOptions['action']>) =>
  digest(['separate-phone-review', threadId, version, action]);
const answerCommand = (key: string) => stableUuid('question-answer:' + key);
const gmailInstruction = (note: Note, version: string | undefined) =>
  digest([version, note.pointId, note.quote, note.verdict, note.text, note.option]);
const gmailEditProof = (note: Note, version: string | undefined) =>
  digest([gmailInstruction(note, version), note.after]);
const GMAIL_EDIT_AGAIN = 'Review this edit again.';
const gmailEditFailure = {code:'edit_required',error:GMAIL_EDIT_AGAIN} as const;

const reviewRequest = (threadId: string, target: 't3' | 'notion', options: ReviewSendOptions) => ({
  key:digest(['review-key', options.requestKey]),
  envelope:digest([threadId, target, options.via ?? 'g2',
    options.sourceVersion, options.revision, options.action]),
});
const reviewUnknown = (delivered: 't3' | 'notion'): SendResult => ({
  ok:false, delivered, code:'send_unconfirmed',
  error: delivered === 't3' ? 'Send unconfirmed. Check T3.' : 'Send unconfirmed. Check Notion.',
});

/** Device id used when a request carries no X-Pinpoint-Device header (the local desk app). */
export const LOCAL_DEVICE = 'local';

/** The one inbox row for "Since you looked". */
function catchUpItem(catchUp: CatchUp): InboxItem {
  const count = catchUp.entries.length;
  const needs = catchUp.entries.filter((entry) => entry.needsYou).length;
  return {
    threadId: CATCH_UP_ID,
    title: CATCH_UP_TITLE,
    project: catchUp.thread.project,
    attention: 'report',
    summary: formatNeedsSummary(`${count} update${count === 1 ? '' : 's'}`, needs),
    updatedAt: catchUp.thread.updatedAt,
    deckReady: true,
    pointCount: count,
    draftNotes: 0,
    kind: 'catch-up',
    ...(needs > 0 ? { needsYou: needs } : {}),
  };
}

const PRIVATE_REVIEW = 'Review this private text on your phone.';
const GMAIL_PRIVATE_REVIEW = 'Open this draft in Gmail.';
const readingKey = (threadId: string, deviceId: string) => JSON.stringify([threadId, deviceId]);
const privateGmailDraft = ({text, target}: AttentionSource) =>
  [text, target?.subject, target?.recipient].some(containsPrivateText);

const PHONE_AGREE_MESSAGE = 'Approved from Pinpoint on the phone. Continue.';

export class PinpointService {
  readonly env: Env;
  readonly inbox: InboxService;
  private readonly t3: T3Client;
  private readonly t3Live: boolean;
  private readonly telegram: TelegramNotifier;
  private readonly splitter: Splitter;
  private readonly decks: DeckStore;
  private readonly reviews: ReviewStore;
  private readonly voice: VoiceTranscriber;
  private readonly sources: ReviewSource[];
  private readonly llm?: LlmConnector;
  private readonly editLlm?: SentenceRewrite;
  private readonly catchUp: CatchUpService;
  private readonly refreshSecrets: () => void;
  private t3Probe: { at: number; value: Health['t3'] } | null = null;
  private telegramStarted = false;
  /** Thread ids with a send in flight, so a double tap cannot post twice. */
  private readonly sends = new Set<string>();
  // A send reads and holds the exact saved draft through delivery; a save
  // cannot cross this boundary. Multiple sends are deduplicated in SQLite.
  private readonly reviewSteps = new Map<string, {writes: boolean; users: number}>();
  private readonly reviewInFlight = new Map<string, {envelope: string; result: Promise<SendResult>}>();
  private readonly shown = new ShownReviewDecks();
  private readonly shownForEdit = new ShownReviewDecks();

  constructor(deps: ServiceDeps) {
    this.env = deps.env;
    this.refreshSecrets = configureDeskRedaction(deps.env);
    this.t3 = deps.t3;
    this.t3Live = deps.t3Live;
    this.telegram = deps.telegram;
    this.splitter = deps.splitter;
    this.decks = deps.decks;
    this.reviews = deps.reviews;
    this.voice = deps.voice;
    this.sources = deps.sources ?? [new T3ReviewSource(deps.t3, { demo: deps.env.mode === 'demo' })];
    this.llm = deps.llm;
    const persist = deps.env.mode === 'live';
    this.editLlm =
      deps.editLlm ??
      (deps.env.mode === 'live' && deps.env.splitterProvider !== 'fixture'
        ? deps.llm
          ? async ({ system, user }) => deps.llm!.complete({ system, user, maxTokens: 200 })
          : async ({ system, user }) =>
              runOpencode(`${system}\n\n${user}`, deps.env.splitterModel, 20_000)
        : undefined);
    this.inbox = new InboxService({
      env: deps.env,
      sources: this.sources,
      telegram: deps.telegram,
      splitter: deps.splitter,
      decks: deps.decks,
      reviews: deps.reviews,
      revisions: deps.revisions ?? new RevisionTracker(persist ? deps.env.dataDir : undefined),
      ...(deps.notes ? { notes: deps.notes } : {}),
      precomputed: deps.precomputed,
      ...(deps.env.mode === 'live' || this.t3Live ? {
        checkT3Access: this.t3Live && this.t3.assertAllowedThread
          ? this.t3.assertAllowedThread.bind(this.t3)
          : async () => { throw new HttpError(404, 'Thread is not allowed.', 'not_allowed'); },
      } : {}),
    });
    const activity = deps.t3.activity?.bind(deps.t3);
    this.catchUp = new CatchUpService(
      deps.catchUpProvider ??
        (activity
          ? createT3CatchUpProvider({ activity, ...(deps.llm ? { llm: deps.llm } : {}) })
          : async () => []),
      deps.seen ?? new SeenTracker(persist ? deps.env.dataDir : undefined),
    );
  }

  async start(): Promise<void> {
    try {
      await this.telegram.start();
      this.telegramStarted = true;
    } catch (error) {
      this.telegramStarted = false;
      console.warn(`[service] telegram start failed: ${errorMessage(error)}`);
    }
    await this.inbox.init();
  }

  async preload(): Promise<void> {
    await this.inbox.preload();
  }

  async stop(): Promise<void> {
    await this.inbox.stop();
    try {
      await this.telegram.stop();
    } catch (error) {
      console.warn(`[service] telegram stop failed: ${errorMessage(error)}`);
    }
  }

  async health(): Promise<Health> {
    let telegram: Health['telegram'];
    if (this.telegram.mode === 'dry-run') telegram = 'dry-run';
    else telegram = this.telegramStarted ? 'ok' : 'error';
    return {
      ok: true,
      mode: this.env.mode,
      t3: await this.probeT3(),
      telegram,
      splitter: this.splitter.label,
    };
  }

  private async probeT3(): Promise<Health['t3']> {
    if (this.env.mode === 'demo' || !this.t3Live) return 'off';
    if (this.t3Probe && Date.now() - this.t3Probe.at < 10_000) return this.t3Probe.value;
    const probe = this.t3.listAttention().then(
      (): Health['t3'] => 'ok',
      (error: unknown): Health['t3'] =>
        /401|403|unauthor|forbidden|bearer|token/i.test(errorMessage(error))
          ? 'unauthorized'
          : 'unreachable',
    );
    const timeout = new Promise<Health['t3']>((resolve) => {
      const timer = setTimeout(() => resolve('unreachable'), 2_500);
      timer.unref?.();
    });
    const value = await Promise.race([probe, timeout]);
    this.t3Probe = { at: Date.now(), value };
    return value;
  }

  /**
   * GET /api/inbox: the items that need you, the glance status across every
   * agent, and (when this device has unseen agent updates) "Since you looked".
   */
  async listInbox(deviceId = LOCAL_DEVICE): Promise<InboxResponse & { updatedAt: string }> {
    this.refreshSecrets();
    const base = await this.inbox.listInbox();
    const [catchUp, counts] = await Promise.all([
      this.scopedCatchUp(deviceId).catch(() => undefined),
      this.t3.status?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    const status: AgentStatus = {
      needYou: base.items.filter((item) => item.kind !== 'working').length,
      working: counts?.working ?? base.items.filter((item) => item.kind === 'working').length,
      doneToday: counts?.doneToday ?? 0,
    };
    const items = sortInbox(catchUp ? [...base.items, catchUpItem(catchUp)] : base.items);
    this.refreshSecrets();
    return { items: redactPublic(items), status, updatedAt: base.updatedAt };
  }

  async threadMessage(
    threadId: string, input: ThreadMessageInput, deviceId = LOCAL_DEVICE, requestKey?: string,
  ): Promise<ThreadMessageResult> {
    this.refreshSecrets();
    if (!validRequestKey(requestKey)) return messageFailure(threadId, 'failed', 'Request key required. Nothing sent.');
    if (!this.t3Live || !this.t3.threadMessage) {
      return messageFailure(threadId, 'unsupported', "This desk isn't connected to T3.");
    }
    return redactPublic(await this.t3.threadMessage(threadId, input, deviceId, requestKey));
  }

  async threadLive(threadId: string): Promise<ThreadLive> {
    this.refreshSecrets();
    if (!this.t3Live || !this.t3.threadLive) {
      throw new HttpError(404, "This desk isn't connected to T3.", 'unsupported');
    }
    try {
      return redactPublic(await this.t3.threadLive(threadId));
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'not_found') {
        throw new HttpError(404, 'Thread is not allowed.', 'not_allowed');
      }
      throw new HttpError(502, 'Could not load T3 progress.', 'failed');
    }
  }

  /** POST /api/task: hand a new job to a real agent in the first allowed project. */
  async task(raw: unknown, requestKey?: string): Promise<TaskResult & {code?: string}> {
    this.refreshSecrets();
    const text = normalizeTaskText(raw);
    if (!text) return { ok: false, error: 'Say what you want done.' };
    if (containsPrivateText(text)) return { ok: false, error: PRIVATE_REVIEW };
    if (this.env.mode === 'live' && !validRequestKey(requestKey)) {
      return {ok:false, code:'client_update_required', error:'Update Pinpoint on your glasses'};
    }
    const title = taskTitle(text);
    if (!this.t3.startTask) return { ok: false, title, error: "This desk can't start tasks." };
    try {
      const input = {text, title, requestKey};
      return redactPublic(await this.t3.startTask(input));
    } catch {
      return this.env.mode === 'live'
        ? {ok:false, code:'send_unconfirmed', error:'Send unconfirmed. Check T3.'}
        : {ok:false, title, error:"Couldn't start the task. Try again."};
    }
  }

  private async scopedCatchUp(deviceId: string): Promise<CatchUp | undefined> {
    const found = await this.catchUp.forDevice(deviceId);
    if (!found) return undefined;
    const checks = await Promise.all(found.entries.map((entry) =>
      this.inbox.assertAccessible(entry.threadRef).then(() => true, () => false)));
    return buildCatchUp(found.entries.filter((_, index) => checks[index]).map(redactPublic));
  }

  private async catchUpFor(deviceId: string): Promise<CatchUp> {
    const found = await this.scopedCatchUp(deviceId);
    if (!found) throw new HttpError(404, 'Nothing new since you looked', 'not_found');
    return found;
  }

  async getDeckHttp(threadId: string, deviceId = LOCAL_DEVICE): Promise<DeckLookup> {
    this.refreshSecrets();
    if (threadId === CATCH_UP_ID) {
      const found = await this.scopedCatchUp(deviceId).catch(() => undefined);
      return found ? { status: 'ready', deck: publicDeck(found.deck, found.source) } : { status: 'missing' };
    }
    try {
      const lookup = await this.inbox.getDeck(threadId, false);
      if (lookup.status !== 'ready') return lookup;
      // The normal inbox lookup already fetched this source. If it changes while a
      // deck builds, publicDeck refuses to mix the newer text with the older points.
      const source = await this.inbox.sourceForThread(threadId).catch((error: unknown) => {
        if (error instanceof HttpError && error.code === 'not_allowed') throw error;
        return undefined;
      });
      await this.inbox.assertAccessible(threadId);
      this.refreshSecrets();
      const deck = publicDeck(lookup.deck, source);
      if (source && source.sourceMessageId === lookup.deck.sourceMessageId &&
          sourceVersion(source.sourceMessageId, redactSourceText(source.text)) === lookup.deck.sourceVersion) {
        // Only bind to the layout actually being returned, never just a warmed deck.
        this.shown.remember(readingKey(threadId, deviceId), lookup.deck, source);
        this.shownForEdit.remember(threadId, lookup.deck, source);
      }
      return { status: 'ready', deck };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Could not load deck: ${errorMessage(error)}`, 't3_error');
    }
  }

  /** POST /api/ask/:threadId — deterministic exact-sentence retrieval, optionally phrased. */
  async ask(threadId: string, question: string, deviceId = LOCAL_DEVICE): Promise<AskResult> {
    this.refreshSecrets();
    const started = Date.now();
    const result = await this.askOnce(threadId, question, deviceId);
    console.info(`[ask] ${result.ok ? 'answered' : 'no match'} in ${Date.now() - started}ms`);
    if (threadId !== CATCH_UP_ID) await this.inbox.assertAccessible(threadId);
    const { quote, ...rest } = result;
    this.refreshSecrets();
    return { ...redactPublic(rest), ...(quote ? {quote: redactSourceText(quote)} : {}) };
  }

  private async askOnce(threadId: string, question: string, deviceId: string): Promise<AskResult> {
    if (threadId === CATCH_UP_ID) {
      const found = await this.catchUpFor(deviceId);
      return askOutput({
        question,
        sourceText: redactSourceText(found.source.text),
        points: found.deck.points,
        ...(this.llm ? { llm: this.llm } : {}),
      });
    }
    const deck = await this.requireDeck(threadId);
    let source: Awaited<ReturnType<InboxService['sourceForThread']>>;
    try {
      source = await this.inbox.sourceForThread(threadId);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Could not load the output: ${errorMessage(error)}`, 'source_error');
    }
    return askOutput({
      question,
      sourceText: redactSourceText(source.text),
      points: deck.points,
      ...(this.llm ? { llm: this.llm } : {}),
    });
  }

  private async requireThread(threadId: string): Promise<AttentionThread> {
    let thread: AttentionThread | undefined;
    try {
      thread = await this.inbox.lookupThread(threadId);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Could not load review items: ${errorMessage(error)}`, 'source_error');
    }
    if (!thread) throw new HttpError(404, `Unknown thread ${threadId}`, 'not_found');
    return thread;
  }

  private async requireDeck(threadId: string): Promise<Deck> {
    let lookup: DeckLookup;
    try {
      lookup = await this.inbox.getDeck(threadId, true);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Could not build deck: ${errorMessage(error)}`, 'splitter_error');
    }
    if (lookup.status === 'missing') {
      throw new HttpError(404, `Unknown thread ${threadId}`, 'not_found');
    }
    if (lookup.status === 'pending') {
      throw new HttpError(503, 'Deck is still being built', 'pending');
    }
    return lookup.deck;
  }

  /** Re-check write scope; a cached deck isn't authorization. */
  private async assertReviewWriteAllowed(threadId: string): Promise<void> {
    this.refreshSecrets();
    await this.inbox.assertAccessible(threadId, true);
  }

  private async reviewSource(threadId: string): Promise<AttentionSource> {
    const source = await this.inbox.sourceForThread(threadId, true);
    this.refreshSecrets();
    return source;
  }

  private draftFor(existing: ReviewDraft | null, deck: Deck, source: AttentionSource): ReviewDraft {
    if (existing?.notes.length) {
      verifySavedNotes(existing, deck, source);
      return existing;
    }
    return normalizeDraft({
      ...(existing ?? emptyDraft(deck.threadId)),
      sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
    });
  }

  private bindDraft(draft: ReviewDraft, deck: Deck, source: AttentionSource): ReviewDraft {
    return {...draft, sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
      deckBinding: deckBinding(deck, source), notes: bindNotes(draft.notes, deck, source)};
  }

  private displayDraft(draft: ReviewDraft): ReviewDraft {
    const visible = redactPublic({
      ...draft, notes:draft.notes.map(({editProof: _deskOnly, ...note}) => note),
    });
    return this.env.mode === 'live' ? {...visible, revision:reviewRevision(draft)} : visible;
  }

  private saveDraft(draft: ReviewDraft): Promise<ReviewDraft> {
    return this.reviews.put(this.env.mode === 'live' ? {...draft, revision:randomUUID()} : draft);
  }

  private async withReviewStep<T>(threadId: string, write: boolean, run: () => Promise<T>): Promise<T> {
    if (this.env.mode !== 'live') return run();
    const active = this.reviewSteps.get(threadId);
    if (active && (write || active.writes)) throw this.reviewChangedFor(threadId);
    const step = active ?? {writes:write,users:0};
    step.users++;
    this.reviewSteps.set(threadId, step);
    try { return await run(); }
    finally { if (--step.users === 0) this.reviewSteps.delete(threadId); }
  }

  private reviewChangedFor(threadId: string): HttpError {
    return this.inbox.sourceFor(threadId)?.app === 'gmail'
      ? new HttpError(409, GMAIL_CHANGED, 'changed') : reviewChanged();
  }

  private emptyReview(threadId: string, source: AttentionSource): ReviewDraft {
    return emptyDraft(threadId, source.sourceMessageId, sourceVersion(source.sourceMessageId, redactSourceText(source.text)));
  }

  async getDraft(threadId: string, deviceId = LOCAL_DEVICE): Promise<ReviewDraft> {
    this.refreshSecrets();
    if (threadId === CATCH_UP_ID) {
      return this.displayDraft(this.emptyReview(threadId, (await this.catchUpFor(deviceId)).source));
    }
    await this.inbox.assertAccessible(threadId);
    const existing = await this.reviews.get(threadId);
    await this.inbox.assertAccessible(threadId);
    if (this.env.mode === 'live') {
      if (existing?.notes.length) return this.displayDraft(existing);
      await this.requireThread(threadId);
      const current = this.emptyReview(threadId, await this.reviewSource(threadId));
      return this.displayDraft(existing?.sourceVersion === current.sourceVersion && existing ? existing : current);
    }
    if (existing) return this.displayDraft(existing);
    const deck = this.decks.getForThread(threadId);
    if (deck) return emptyDraft(threadId, deck.sourceMessageId, deck.sourceVersion);
    await this.requireThread(threadId);
    return emptyDraft(threadId);
  }

  async putDraft(threadId: string, input: DraftInput, deviceId = LOCAL_DEVICE): Promise<ReviewDraft> {
    // "Since you looked" is read-only.
    if (threadId === CATCH_UP_ID) return this.getDraft(threadId, deviceId);
    await this.assertReviewWriteAllowed(threadId);
    return this.withReviewStep(threadId, true, () => this.putDraftOnce(threadId, input, deviceId));
  }

  private async putDraftOnce(threadId: string, input: DraftInput, deviceId: string): Promise<ReviewDraft> {
    if (this.env.mode === 'live' && input.notes !== undefined) {
      const points = new Set<string>();
      for (const note of input.notes) {
        if (!noteSchema.safeParse(note).success) throw new HttpError(400, 'Invalid review note.', 'bad_request');
        if (points.has(note.pointId)) throw new HttpError(400, 'Duplicate review point.', 'bad_request');
        points.add(note.pointId);
      }
      if (!input.sourceVersion) throw reviewUpdate();
    }
    const existing = await this.reviews.get(threadId);
    await this.requireThread(threadId);
    if (this.env.mode !== 'live') {
      if (input.notes?.length === 0) {
        return this.displayDraft(await this.saveDraft(mergeDraft(null, threadId, {...input, seen:input.seen ?? existing?.seen})));
      }
      if (input.notes === undefined && !existing?.notes.length) {
        return this.displayDraft(await this.saveDraft(mergeDraft(existing, threadId, input)));
      }
    }

    const source = await this.reviewSource(threadId);
    const deck = await this.requireDeck(threadId);
    const changed = () => this.reviewChangedFor(threadId);
    if ((input.sourceMessageId !== undefined && input.sourceMessageId !== deck.sourceMessageId) ||
        (input.sourceVersion !== undefined && input.sourceVersion !== deck.sourceVersion)) throw changed();
    const base = input.notes?.length === 0
      ? emptyDraft(threadId, deck.sourceMessageId, deck.sourceVersion) : this.draftFor(existing, deck, source);
    const notes = input.notes?.map(({after: _untrustedAfter, editProof: _untrustedProof, ...note}) => {
      if ([note.text, note.option].some(containsPrivateText)) {
        throw new HttpError(409, PRIVATE_REVIEW, 'not_allowed');
      }
      if (isFreeSentence(note.pointId)) {
        if (!input.sourceMessageId || !input.sourceVersion) throw changed();
      } else if (this.env.mode === 'live' &&
          !this.shown.matches(readingKey(threadId, deviceId), deck, source, input.sourceVersion)) {
        throw changed();
      }
      return note;
    });
    const draft = this.bindDraft(mergeDraft(base, threadId, {
      ...input, notes, seen:input.seen ?? (input.notes?.length === 0 ? existing?.seen : undefined),
    }), deck, source);
    if (input.notes !== undefined) {
      const gmail = this.inbox.sourceFor(threadId)?.app === 'gmail' && this.env.mode === 'live';
      draft.notes = draft.notes.map(note => {
        const old = base.notes.find((saved) => saved.pointId === note.pointId);
        if (old?.after === undefined || (gmail &&
            gmailInstruction(old, base.sourceVersion) !== gmailInstruction(note, draft.sourceVersion))) return note;
        // Keep an older unverifiable edit only if the instruction is unchanged;
        // delivery will refuse it rather than using an old or invented proof.
        return {...note, after:old.after, ...(old.editProof ? {editProof:old.editProof} : {})};
      });
    }
    return this.displayDraft(await this.saveDraft(draft));
  }

  async preview(threadId: string, deviceId = LOCAL_DEVICE): Promise<PreviewResult> {
    this.refreshSecrets();
    if (threadId === CATCH_UP_ID) {
      const found = await this.catchUpFor(deviceId);
      return composeReview(found.deck, emptyDraft(threadId, found.deck.sourceMessageId));
    }
    await this.inbox.assertAccessible(threadId);
    const saved = await this.reviews.get(threadId);
    const source = await this.reviewSource(threadId).catch((error: unknown) => {
      if (saved?.notes.length && !(error instanceof HttpError && error.code === 'not_allowed')) throw reviewChanged();
      throw error;
    });
    const deck = await this.requireDeck(threadId);
    const draft = this.draftFor(saved, deck, source);
    return redactPublic(composeReview({...deck, sourceText: requireDeckSource(deck, source)}, draft));
  }

  async send(
    threadId: string,
    options: ReviewSendOptions = {},
  ): Promise<SendResult> {
    if (threadId === CATCH_UP_ID) {
      const device = options.deviceId ?? LOCAL_DEVICE;
      const visible = await this.scopedCatchUp(device);
      if (this.env.mode === 'live') {
        if (!options.sourceVersion || !options.revision) throw reviewUpdate();
        if (visible) {
          const snapshot = this.emptyReview(threadId, visible.source);
          if (options.sourceVersion !== snapshot.sourceVersion || options.revision !== reviewRevision(snapshot)) throw reviewChanged();
        }
      }
      const count = this.catchUp.markSeen(device, visible?.entries ?? []);
      if (count === 0) throw new HttpError(404, 'Nothing new since you looked', 'not_found');
      return {
        ok: true,
        delivered: this.env.mode === 'demo' ? 'demo-log' : 't3',
        receipt: {
          lines: [{ app: 't3', text: `Marked ${count} update${count === 1 ? '' : 's'} seen`, ok: true }],
        },
      };
    }
    try {
      await this.assertReviewWriteAllowed(threadId);
    } catch (error) {
      // An approved Notion page can disappear from the attention list. An
      // exact replay still works after restart, but only if this connector
      // can read the page now; the stored receipt alone never grants access.
      if (this.env.mode === 'live' && threadId.startsWith('notion:') && validRequestKey(options.requestKey)) {
        const notion = this.sources.find((candidate) => candidate.app === 'notion');
        const journal = notion && await MessageJournal.open(this.env.dataDir).catch(() => undefined);
        if (journal) {
          try {
            const {key, envelope} = reviewRequest(threadId, 'notion', options);
            const previous = journal.findReview(key, envelope, 'notion');
            if (previous && await notion.getSource(threadId).catch(() => undefined)) return redactPublic(previous);
          } finally { try { journal.close(); } catch { /* No write was attempted. */ } }
        }
      }
      throw error;
    }
    if (this.env.mode === 'live' && (!options.sourceVersion || !options.revision)) throw reviewUpdate();
    try {
      await this.requireThread(threadId);
    } catch (error) {
      // Scope was checked above, but a T3 question can stop appearing in
      // attention as soon as it is answered. The exact recorded result is
      // still available to the original key without reopening the review.
      if (this.env.mode === 'live' && error instanceof HttpError && error.code === 'not_found' &&
          !/^(gmail|notion):/.test(threadId) && validRequestKey(options.requestKey)) {
        const journal = await MessageJournal.open(this.env.dataDir).catch(() => undefined);
        if (journal) {
          try {
            const {key,envelope} = reviewRequest(threadId, 't3', options);
            const previous = journal.findReview(key, envelope, 't3');
            if (previous) {
              await this.assertReviewWriteAllowed(threadId);
              return redactPublic(previous);
            }
          } finally { try { journal.close(); } catch { /* No write was attempted. */ } }
        }
      }
      throw error;
    }
    const target = this.inbox.sourceFor(threadId)?.app;
    if (this.env.mode === 'live' && (target === 't3' || target === 'notion')) {
      return this.sendProtected(threadId, target, options);
    }
    // Gmail retains its own version/confirmation protection.
    if (this.sends.has(threadId)) {
      throw new HttpError(409, 'A review is already being sent for this thread', 'conflict');
    }
    this.sends.add(threadId);
    try {
      return await this.sendOnce(threadId, options);
    } catch (error) {
      if (this.inbox.sourceFor(threadId)?.app === 'gmail' &&
          error instanceof HttpError && error.code === 'changed') {
        return {ok:false, delivered:'gmail', code:'changed', error:GMAIL_CHANGED};
      }
      throw error;
    } finally {
      this.sends.delete(threadId);
    }
  }

  private async sendProtected(threadId: string, target: 't3' | 'notion', options: ReviewSendOptions): Promise<SendResult> {
    if (!validRequestKey(options.requestKey)) {
      return {ok:false, delivered:target, code:'client_update_required', error:REVIEW_UPDATE};
    }
    const {key, envelope} = reviewRequest(threadId, target, options);
    const inFlight = this.reviewInFlight.get(key);
    if (inFlight) {
      if (inFlight.envelope !== envelope) return {ok:false, delivered:target, code:'changed', error:'Request key already used.'};
      const result = await inFlight.result;
      if (target === 't3') await this.assertReviewWriteAllowed(threadId);
      return result;
    }
    if (this.reviewInFlight.size >= 256) {
      return {ok:false, delivered:target, code:'failed', error:'Too many sends. Try again soon.'};
    }
    const result = this.runProtectedReview(threadId, target, options, key, envelope);
    this.reviewInFlight.set(key, {envelope, result});
    try { return await result; }
    finally { this.reviewInFlight.delete(key); }
  }

  private async runProtectedReview(
    threadId: string, target: 't3' | 'notion', options: ReviewSendOptions, key: string, envelope: string,
  ): Promise<SendResult> {
    const unavailable: SendResult = {ok:false, delivered:target, code:'failed', error:'Review records unavailable.'};
    const journal = await MessageJournal.open(this.env.dataDir).catch(() => undefined);
    if (!journal) return unavailable;
    try {
      let previous: SendResult | undefined;
      try { previous = journal.findReview(key, envelope, target); } catch { return unavailable; }
      if (previous) {
        if (target === 'notion') await this.reviewSource(threadId);
        return redactPublic(previous);
      }
      const unknown = reviewUnknown(target);
      return await this.sendOnce(threadId, options, {
        answerCommandId:answerCommand(key),
        claim: async (draft, deck, detail, message) => {
          const notes = draft.notes.map(({pointId, verdict, quote, text, option, after}) =>
            [pointId, verdict, quote, text, option, after]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
          const content = digest([target, threadId, deck.sourceVersion, detail.question?.version,
            target === 't3' && detail.kind !== 'question' ? message : notes]);
          const question = target === 't3' ? detail.question : undefined;
          const questionVersion = question && (question.version ?? digest(question.questions));
          // A Notion batch can partly post; a T3 request can only be answered
          // once. Neither scope depends on the chosen words or device.
          const scope = question
            ? digest(['t3-question', threadId, question.requestId, questionVersion])
            : target === 'notion' ? digest([target, threadId, deck.sourceVersion]) : content;
          const fingerprint = digest([envelope, deck.sourceVersion, reviewRevision(draft), content]);
          try {
            const owner = question && journal.reviewScopeOwner(scope);
            if (owner && questionVersion && this.t3.questionAnswerState) {
              const state = await this.t3.questionAnswerState(threadId, question.requestId, questionVersion, answerCommand(owner));
              if (state === 'answered') return {ok:false, delivered:'t3',code:'changed',error:REVIEW_CHANGED};
              if (state === 'rejected_waiting') journal.releaseReviewScope(scope, owner);
            }
            return journal.claimReview(key, envelope, fingerprint, content, scope, unknown, question ? unknown : undefined);
          } catch { return unavailable; }
        },
        finish: (result, release) => {
          try { journal.finishReview(key, result, release); return result; } catch { return unknown; }
        },
        unknown,
      });
    } finally {
      try { journal.close(); } catch { /* The persisted reservation still prevents a resend. */ }
    }
  }

  private sendOnce(threadId: string, options: ReviewSendOptions, journal?: ReviewSendJournal): Promise<SendResult> {
    return this.withReviewStep(threadId, false, () => this.sendLocked(threadId, options, journal));
  }

  private async sendLocked(threadId: string, options: ReviewSendOptions, journal?: ReviewSendJournal): Promise<SendResult> {
    const via = options.via ?? 'g2';
    const thread = await this.requireThread(threadId);
    const saved = await this.reviews.get(threadId);
    const source = this.inbox.sourceFor(threadId) ?? this.sources[0];
    const delivered = this.deliveredFor(source?.app);
    let detail: AttentionSource;
    try {
      detail = await this.reviewSource(threadId);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (saved?.notes.length) throw reviewChanged();
      return { ok: false, delivered, error: 'No review source is available for this item' };
    }
    if (!source) return { ok: false, delivered, error: 'No review source is available for this item' };

    // This body is sent as a whole (unlike a comment), even if only one
    // sentence is edited. Never pass a masked draft to the Gmail connector.
    if (source.app === 'gmail' && privateGmailDraft(detail)) return {ok:false, delivered, error:GMAIL_PRIVATE_REVIEW};
    const deck = await this.requireDeck(threadId);
    const fresh = this.emptyReview(threadId, detail);
    const changed = () => this.reviewChangedFor(threadId);
    if ((options.confirmedBinding && options.confirmedBinding !== deckBinding(deck, detail)) ||
        (options.sourceVersion !== undefined && options.sourceVersion !== deck.sourceVersion)) throw changed();
    if (this.env.mode === 'live' && (!options.sourceVersion || !options.revision)) throw reviewUpdate();
    const current = saved && (saved.notes.length || saved.sourceVersion === fresh.sourceVersion) ? saved : fresh;
    const expectedRevision = options.action && options.sourceVersion
      ? phoneRevision(threadId, options.sourceVersion, options.action) : reviewRevision(current);
    if (this.env.mode === 'live' && options.revision !== expectedRevision) throw changed();
    let draft = options.action ? fresh : this.draftFor(saved, deck, detail);
    if (options.action) {
      if (!options.sourceVersion) throw reviewUpdate();
      if (!this.inbox.matchesNotifiedDeck(threadId, deck, detail, options.sourceVersion)) throw changed();
      const action = options.action;
      if (action.kind === 'answer') {
        if (containsPrivateText(action.option)) throw new HttpError(409, PRIVATE_REVIEW, 'not_allowed');
        const notes = draft.notes.filter((note) => note.pointId !== action.pointId);
        notes.push({pointId:action.pointId, verdict:'answer', option:action.option});
        draft = this.bindDraft(mergeDraft(draft, threadId, {notes}), deck, detail);
      } else if (action.kind === 'approve' && source.app === 'notion' ||
                 action.kind === 'agree' && source.app === 't3' && detail.kind === 'question') {
        draft = emptyDraft(threadId, deck.sourceMessageId, deck.sourceVersion);
      } else {
        throw new HttpError(409, 'Open the output and use Approve.', 'changed');
      }
    }
    if (this.env.mode === 'live') draft = {...draft, revision:expectedRevision};
    if (this.env.mode === 'live' && source.app === 'gmail' && draft.notes.some((note) =>
        note.after === undefined || note.editProof !== gmailEditProof(note, draft.sourceVersion))) {
      return {ok:false,delivered:'gmail',...gmailEditFailure};
    }
    const free = draft.notes.some((note) => isFreeSentence(note.pointId));
    const visible = requireDeckSource(deck, detail);
    if (draft.notes.some((note) => [note.text, note.option, note.quote, note.after].some(containsPrivateText)) ||
        (draft.notes.length === 0 && containsPrivateText(detail.text))) {
      return {ok:false, delivered, error:source.app === 'gmail' ? GMAIL_PRIVATE_REVIEW : PRIVATE_REVIEW};
    }
    const question = journal && source.app === 't3' && detail.kind === 'question' ? detail.question : undefined;
    if (journal && source.app === 't3' && detail.kind === 'question' && !question) throw changed();
    let answers: Record<string, string> | undefined;
    if (question) {
      if (free) throw new HttpError(409, 'Answer the T3 question first.', 'changed');
      const chosen = question.questions.flatMap((item) => {
        const point = deck.points.find((candidate) => candidate.questionId === item.id);
        const note = draft.notes.find((candidate) => candidate.pointId === point?.id);
        const answer = note?.option ?? note?.text ?? item.options[0];
        return answer ? [[item.id, answer] as const] : [];
      });
      if (!chosen.length) throw new HttpError(409, 'Answer the T3 question first.', 'changed');
      answers = Object.fromEntries(chosen);
      if (Object.values(answers).some(containsPrivateText)) return {ok:false,delivered,error:PRIVATE_REVIEW};
    }
    if (this.t3Live && source.app === 't3' && detail.kind !== 'question' && (
      draft.notes.length === 0 || (detail.kind === 'plan' && !free &&
        !draft.notes.some((note) => note.verdict === 'object'))
    )) {
      throw new HttpError(409, 'Open the output and use Approve.', 'changed');
    }
    const preview = composeReview({...deck, sourceText: visible}, draft);
    if (source.app === 't3' && containsPrivateText(preview.message)) {
      return {ok:false, delivered, error:PRIVATE_REVIEW};
    }
    await this.assertReviewWriteAllowed(threadId);
    const previous = await journal?.claim(draft, deck, detail, preview.message);
    if (previous) return redactPublic(previous);
    const context = {threadId, source:detail, ...(journal ? {writes:0} : {}),
      ...(question ? {answerCommandId:journal!.answerCommandId} : {})};
    let delivery: SourceDelivery;
    try {
      delivery = await reviewDispatch.run(context, async () => {
        if (question && answers) {
          await this.t3.answerQuestion(threadId, question.requestId, answers);
          if (draft.notes.some((note) => note.verdict !== 'answer')) await this.t3.sendMessage(threadId, preview.message);
          return {delivered:'t3'} as const;
        }
        return source.deliver({thread, deck, draft, message:preview.message, source:detail});
      });
    } catch (error) {
      if (journal) {
        if (!(error instanceof ReviewNotSentError) || context.writes !== 0) return journal.finish(journal.unknown, false);
        const reason = error.reason;
        return journal.finish({ok:false, delivered, code:reason instanceof HttpError ? reason.code : 'failed',
          error:reason instanceof HttpError ? reason.message : 'Could not submit the review.'}, true);
      }
      if (error instanceof HttpError && error.message === REVIEW_CHANGED) throw error;
      return { ok: false, delivered, error: redactDisplayText(error instanceof Error ? error.message : String(error)) };
    }
    if (journal && (delivery.error || delivery.receipt?.lines.some((line) => !line.ok))) {
      // Keep the write reserved, but do not hide provider-confirmed partial
      // progress. The person needs to know which comments landed and whether
      // status was attempted before checking the source app. Receipt evidence
      // never turns a partial batch into a successful or retryable send.
      return journal.finish({ ...journal.unknown,
        ...(delivery.receipt ? {receipt:redactPublic(delivery.receipt)} : {}),
      }, false);
    }

    let telegramLink: string | undefined;
    let telegramError: string | undefined;
    try {
      const result = await this.telegram.onReviewSent(
        redactPublic(thread),
        deck,
        this.displayDraft(draft),
        redactDisplayText(preview.message),
        redactPublic(delivery.receipt),
        { via },
      );
      telegramLink = result.link;
    } catch (error) {
      telegramError = errorMessage(error);
      console.warn(`[service] telegram onReviewSent failed: ${telegramError}`);
    }

    const result: SendResult = redactPublic({
      ok: !delivery.error,
      delivered: delivery.delivered,
      ...(delivery.receipt ? { receipt: delivery.receipt } : {}),
      ...(telegramLink ? { telegramLink } : {}),
      ...(delivery.error ?? telegramError
        ? { error: [delivery.error, telegramError ? `Telegram: ${telegramError}` : ''].filter(Boolean).join('; ') }
        : {}),
    });
    const recorded = journal ? journal.finish(result, false) : result;
    if (recorded.ok) {
      this.inbox.markReviewed(deck);
      if (!options.action && (!journal || JSON.stringify(await this.reviews.get(threadId)) === JSON.stringify(saved))) {
        await this.reviews.clear(threadId);
      }
    }
    return recorded;
  }

  private deliveredFor(app: AppId | undefined): SendResult['delivered'] {
    if (this.env.mode === 'demo') return 'demo-log';
    if (app === 'notion') return 'notion';
    if (app === 'gmail') return 'gmail';
    return 't3';
  }

  /**
   * POST /api/edit/:threadId — apply one spoken note to one draft sentence.
   * The result is saved on the note (`Note.after`) so preview and send use it.
   */
  async edit(
    threadId: string, pointId: string, text: string, span?: { quote?: string; sourceMessageId?: string; sourceVersion?: string },
  ): Promise<EditResult> {
    await this.assertReviewWriteAllowed(threadId);
    if (this.env.mode === 'live' && !span?.sourceVersion) {
      return {ok:false, pointId, before:'', error:REVIEW_UPDATE, code:'client_update_required'};
    }
    const thread = await this.requireThread(threadId);
    const original = await this.reviewSource(threadId);
    const source = this.inbox.sourceFor(threadId) ?? this.sources[0];
    const gmail = source?.app === 'gmail';
    const privateEdit = (): EditResult => ({ok:false, pointId, before:'', error: gmail ? GMAIL_PRIVATE_REVIEW : PRIVATE_REVIEW});
    if ((gmail ? privateGmailDraft(original) : containsPrivateText(original.text)) ||
        containsPrivateText(text)) return privateEdit();
    const deck = await this.requireDeck(threadId);
    const visible = requireDeckSource(deck, original);
    const saved = await this.reviews.get(threadId);
    const draft = this.draftFor(saved, deck, original);
    const existing = draft.notes.find((note) => note.pointId === pointId);
    const editAgain = (): EditResult => ({ok:false,pointId,before:'',...gmailEditFailure});
    if (gmail && this.env.mode === 'live' && existing && existing.text !== text) return editAgain();
    const free = isFreeSentence(pointId);
    if ((span?.sourceMessageId !== undefined && span.sourceMessageId !== original.sourceMessageId) ||
        (span?.sourceVersion !== undefined && span.sourceVersion !== deck.sourceVersion)) throw reviewChanged();
    if (!existing && (free ? !span?.sourceMessageId || !span?.sourceVersion :
        this.env.mode !== 'demo' && !this.shownForEdit.matches(threadId, deck, original, span?.sourceVersion))) {
      throw reviewChanged();
    }
    let point = deck.points.find((candidate) => candidate.id === pointId);
    if (free) {
      const selected = requireSentence(visible, {pointId, quote:span?.quote ?? existing?.quote});
      if (gmail) requirePlainSentence(original.text, selected);
      point = {id:pointId, index:deck.points.length + 1, kind:'draft', quote:selected.quote, glance:''};
    }
    if (!point || (span?.quote !== undefined && span.quote !== point.quote)) throw reviewChanged();
    const before = existing?.after ?? point.quote;
    if (containsPrivateText(before)) return privateEdit();
    if (!source?.edit) {
      return {
        ok: false,
        pointId,
        before: redactDisplayText(before),
        error: "This item can't be edited here",
      };
    }

    let result: EditResult;
    try {
      result = await source.edit({
        thread,
        point,
        before,
        text,
        ...(this.editLlm ? { llm: this.editLlm } : {}),
      });
    } catch (error) {
      console.warn(`[service] edit failed: ${errorMessage(error)}`);
      return { ok: false, pointId, before: redactDisplayText(before), error: "Couldn't change this line" };
    }
    if (!result.ok) return redactPublic(result);

    const after = result.method === 'delete' ? '' : result.after;
    if (after === undefined) {
      return { ok: false, pointId, before: redactDisplayText(before), error: "Couldn't change this line" };
    }

    const notes: Note[] = draft.notes.filter((note) => note.pointId !== pointId);
    const replacement: Note = {pointId, verdict:existing?.verdict ?? 'note', text,
      ...(existing?.option ? {option:existing.option} : {}), quote:point.quote, after};
    if (gmail && this.env.mode === 'live') replacement.editProof = gmailEditProof(replacement, deck.sourceVersion);
    notes.push(replacement);
    // Keep the editor's real result on the desk. The UI gets only a display copy;
    // autosave above never accepts its copy as a replacement.
    if (after.length > 2000 || hasPinpointMask(after)) return privateEdit();
    return this.withReviewStep(threadId, true, async () => {
      if (this.env.mode === 'live') {
        const latest = await this.reviews.get(threadId);
        const beforeRevision = saved && reviewRevision(saved);
        if (beforeRevision !== (latest && reviewRevision(latest))) return editAgain();
        const current = await this.reviewSource(threadId);
        if (current.sourceMessageId !== original.sourceMessageId || current.text !== original.text) return editAgain();
      }
      const stored = await this.saveDraft(this.bindDraft(mergeDraft(draft, threadId, {notes}), deck, original));
      return redactPublic({...result, ...(this.env.mode === 'live' ? {revision:reviewRevision(stored)} : {})});
    });
  }

  async phone(threadId: string, pointId: string): Promise<{ ok: boolean; link?: string }> {
    this.refreshSecrets();
    const thread = await this.requireThread(threadId);
    const deck = await this.requireDeck(threadId);
    const point = deck.points.find((candidate) => candidate.id === pointId);
    if (!point) throw new HttpError(404, `Unknown point ${pointId}`, 'not_found');
    try {
      await this.inbox.assertAccessible(threadId, true);
      const result = await this.telegram.readOnPhone(redactPublic(thread), deck, point);
      await this.inbox.assertAccessible(threadId);
      return redactPublic({ ok: true, ...(result.link ? { link: result.link } : {}) });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Telegram: ${errorMessage(error)}`, 'telegram_error');
    }
  }

  /** Phone-side "Agree all & continue" shortcut (SPEC §11). */
  async agreeAll(thread: AttentionThread, options: PhoneReview = {}): Promise<void> {
    if (this.env.mode === 'live') {
      return this.phoneReview(thread.threadId, options, {kind:'agree'});
    }
    await this.assertReviewWriteAllowed(thread.threadId);
    const deck = await this.requireDeck(thread.threadId);
    let source: Awaited<ReturnType<InboxService['sourceForThread']>> | undefined;
    try {
      source = await this.inbox.sourceForThread(thread.threadId, this.t3Live);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      source = undefined;
    }
    if (this.t3Live && source?.kind !== 'question') {
      throw new HttpError(409, 'Open the output and use Approve.', 'changed');
    }
    if (source) {
      this.draftFor(await this.reviews.get(thread.threadId), deck, source);
      requireDeckSource(deck, source);
      if (containsPrivateText(source.text)) throw new HttpError(409, PRIVATE_REVIEW, 'not_allowed');
    }
    if (source?.kind === 'question' && source.question) {
      if (this.env.mode !== 'demo' && !this.inbox.matchesNotifiedDeck(thread.threadId, deck, source)) throw reviewChanged();
      const answers: Record<string, string> = {};
      for (const question of source.question.questions) {
        if (containsPrivateText(question.options[0])) throw new HttpError(409, PRIVATE_REVIEW, 'not_allowed');
        if (question.options[0]) answers[question.id] = question.options[0];
      }
      if (Object.keys(answers).length > 0) {
        const requestId = source.question.requestId;
        await reviewDispatch.run({threadId:thread.threadId, source}, () =>
          this.t3.answerQuestion(thread.threadId, requestId, answers));
      }
    }
    await this.t3.sendMessage(thread.threadId, PHONE_AGREE_MESSAGE);
    await this.reviews.clear(thread.threadId);
    console.info(`[service] agree-all from phone for ${redactSecrets(thread.title)}`);
  }

  /**
   * Telegram question button: exactly the glasses answer path. Save one answer
   * note on the draft, then send it through the same source delivery.
   */
  async answer(threadId: string, pointId: string, option: string, options: PhoneReview = {}): Promise<void> {
    if (this.env.mode === 'live') return this.phoneReview(threadId, options, {kind:'answer', pointId, option});
    await this.requireThread(threadId);
    await this.assertReviewWriteAllowed(threadId);
    const source = await this.reviewSource(threadId);
    const deck = await this.requireDeck(threadId);
    const point = deck.points.find((candidate) => candidate.id === pointId);
    if (!point || point.kind !== 'question' || !point.options?.includes(option) ||
        (this.env.mode !== 'demo' && !this.inbox.matchesNotifiedDeck(threadId, deck, source))) throw reviewChanged();
    if (containsPrivateText(option)) throw new HttpError(409, PRIVATE_REVIEW, 'not_allowed');
    const draft = this.draftFor(await this.reviews.get(threadId), deck, source);
    const notes: Note[] = draft.notes.filter((note) => note.pointId !== pointId);
    notes.push({pointId, quote:point.quote, verdict:'answer', option});
    await this.reviews.put(this.bindDraft(mergeDraft(draft, threadId, {notes}), deck, source));
    const result = await this.send(threadId, { via: 'telegram' });
    if (!result.ok) {
      throw new HttpError(502, result.error ?? 'Could not send the answer', 'send_error');
    }
  }

  /**
   * Telegram "✅ Approve" on a Notion card: no notes, so the source sets the page
   * status to Approved. Any notes saved on the phone are deliberately cleared.
   */
  async approve(threadId: string, options: PhoneReview = {}): Promise<void> {
    if (this.env.mode === 'live') return this.phoneReview(threadId, options, {kind:'approve'});
    const thread = await this.requireThread(threadId);
    if (thread.app !== 'notion') {
      throw new HttpError(400, 'Only a Notion page can be approved here', 'bad_request');
    }
    await this.assertReviewWriteAllowed(threadId);
    const source = await this.reviewSource(threadId);
    const deck = await this.requireDeck(threadId);
    const existing = this.draftFor(await this.reviews.get(threadId), deck, source);
    requireDeckSource(deck, source);
    if (this.env.mode !== 'demo' && !this.inbox.matchesNotifiedDeck(threadId, deck, source)) throw reviewChanged();
    await this.reviews.put(emptyDraft(threadId, deck.sourceMessageId, deck.sourceVersion));
    try {
      const result = await this.send(threadId, {via:'telegram', confirmedBinding:deckBinding(deck, source)});
      if (!result.ok) throw new HttpError(502, result.error ?? 'Could not approve the page', 'send_error');
    } catch (error) {
      if (existing.notes.length > 0) await this.reviews.put(existing);
      throw error;
    }
  }

  private async phoneReview(threadId: string, options: PhoneReview, action: NonNullable<ReviewSendOptions['action']>): Promise<void> {
    if (!options.sourceVersion || !validRequestKey(options.requestKey)) {
      await this.assertReviewWriteAllowed(threadId);
      throw reviewUpdate();
    }
    const result = await this.send(threadId, {...options, via:'telegram', action,
      revision:phoneRevision(threadId, options.sourceVersion, action)});
    if (!result.ok) throw new HttpError(502, result.error ?? 'Could not send the review', result.code ?? 'send_error');
  }

  /** Telegram "Send" after the phone confirmation on a Gmail draft. */
  async sendFromTelegram(threadId: string): Promise<void> {
    const result = await this.send(threadId, { via: 'telegram' });
    if (!result.ok) {
      throw new HttpError(502, result.error ?? 'Could not send the draft', 'send_error');
    }
  }

  async transcribe(audio: Buffer, hint?: VoiceHint): Promise<{ text: string; verdict: 'object' | 'note' }> {
    try {
      const result = await this.voice.transcribe(audio, hint);
      this.refreshSecrets();
      return { text: redactDisplayText(result.text), verdict: verdictForTranscript(result.text) };
    } catch (error) {
      throw new HttpError(502, errorMessage(error), 'voice_error');
    }
  }
}
