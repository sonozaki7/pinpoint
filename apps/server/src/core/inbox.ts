import fs from 'node:fs';
import path from 'node:path';
import type { Deck, InboxItem } from '../../../../shared/contract.js';
import type { AttentionSource, AttentionThread, TelegramNotifier } from './types.js';
import type { NotesConnector } from '../connectors/types.js';
import type { Env } from './env.js';
import type { DeckStore } from './decks.js';
import { buildDeck, deckFromPrecomputed } from './decks.js';
import { HttpError, errorMessage } from './errors.js';
import { redactPublic, redactSecrets, redactSourceText } from './redact.js';
import { displayedSource, sourceVersion } from './source-version.js';
import { ShownReviewDecks } from './review-binding.js';
import { needsYouCount } from './evidence.js';
import { sortInbox } from '../../../../shared/inbox-order.js';
import { inboxSummary } from '../../../../shared/summary.js';
import type { ReviewStore } from './reviews.js';
import { clearChanges, RevisionTracker } from './revisions.js';
import type { Splitter } from './splitter/types.js';
import type { ReviewSource } from '../sources/types.js';

const SOURCE_TTL_MS = 5_000;
const NOTIFY_RETRY_MS = 5 * 60_000;
const LIVE_REFRESH_MS = 20_000;

export interface InboxDeps {
  env: Env;
  /** Every configured review surface; T3 is always first. */
  sources: ReviewSource[];
  telegram: TelegramNotifier;
  splitter: Splitter;
  decks: DeckStore;
  reviews: ReviewStore;
  revisions?: RevisionTracker;
  /** Optional Notion search: linked notes are evidence for a flag, never content. */
  notes?: NotesConnector;
  precomputed?: Map<string, Deck>;
  checkT3Access?: (threadId: string, fresh?: boolean) => Promise<void>;
}

export type DeckLookup =
  | { status: 'ready'; deck: Deck }
  | { status: 'pending' }
  | { status: 'missing' };

interface CachedSource {
  source: AttentionSource;
  at: number;
}

/**
 * Owns attention threads, deck warm-up, inbox sorting and one-time Telegram alerts.
 * Deck builds run one at a time so a slow splitter cannot spawn a burst of models.
 */
export class InboxService {
  private readonly env: Env;
  private readonly sources: ReviewSource[];
  private readonly telegram: TelegramNotifier;
  private readonly splitter: Splitter;
  private readonly decks: DeckStore;
  private readonly reviews: ReviewStore;
  private readonly revisions: RevisionTracker;
  private readonly notes?: NotesConnector;
  private readonly checkT3Access?: InboxDeps['checkT3Access'];
  private readonly notesCache = new Map<string, AttentionSource>();
  private readonly precomputed?: Map<string, Deck>;
  private readonly notified = new Set<string>();
  private readonly notifiedDecks = new ShownReviewDecks();
  private readonly notifyFailures = new Map<string, number>();
  private readonly notifyTasks = new Set<Promise<void>>();
  private readonly notifiedFile: string;

  private readonly threads = new Map<string, AttentionThread>();
  private readonly threadSource = new Map<string, ReviewSource>();
  private threadsPromise: Promise<AttentionThread[]> | null = null;
  private readonly sourcesByThread = new Map<string, CachedSource>();
  private readonly sourcePromises = new Map<string, Promise<AttentionSource>>();
  private readonly builds = new Map<string, Promise<Deck>>();
  private queue: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private notifiedSave: Promise<void> = Promise.resolve();

  constructor(deps: InboxDeps) {
    this.env = deps.env;
    this.sources = deps.sources;
    this.telegram = deps.telegram;
    this.splitter = deps.splitter;
    this.decks = deps.decks;
    this.reviews = deps.reviews;
    this.revisions = deps.revisions ?? new RevisionTracker();
    this.notes = deps.notes;
    this.checkT3Access = deps.checkT3Access;
    this.precomputed = deps.precomputed;
    this.notifiedFile = path.join(deps.env.dataDir, 'notified.json');
  }

  async init(): Promise<void> {
    // Dry-run deliveries are not real posts, so they are deliberately not persisted:
    // enabling a bot later must still announce every current thread.
    if (this.telegram.mode === 'live') {
      try {
        const raw: unknown = JSON.parse(fs.readFileSync(this.notifiedFile, 'utf8'));
        if (Array.isArray(raw)) {
          for (const value of raw) if (typeof value === 'string') this.notified.add(value);
        }
      } catch {
        // No notification history yet.
      }
    }
    if (this.env.mode === 'live' && !this.timer) {
      this.timer = setInterval(() => {
        void this.listInbox().catch((error: unknown) => {
          console.warn(`[inbox] background refresh failed: ${errorMessage(error)}`);
        });
      }, LIVE_REFRESH_MS);
      this.timer.unref();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }

  /** Warm decks and deliver any Telegram alerts that are still due. */
  async preload(): Promise<void> {
    await this.listInbox().catch((error: unknown) => {
      console.warn(`[inbox] preload failed: ${errorMessage(error)}`);
    });
    await this.flush();
  }

  private async flush(): Promise<void> {
    await Promise.allSettled([...this.builds.values()]);
    while (this.notifyTasks.size > 0) {
      await Promise.allSettled([...this.notifyTasks]);
    }
    await this.notifiedSave;
  }

  async assertAccessible(threadId: string, fresh = false): Promise<void> {
    if (!this.checkT3Access) return;
    // Only bypass T3 for an item identified by its actual configured external
    // source. A disk deck or review is not proof of the item's owner.
    let source = this.threadSource.get(threadId);
    if (!source && (threadId.startsWith('gmail:') || threadId.startsWith('notion:'))) {
      await this.refreshThreads().catch(() => []);
      source = this.threadSource.get(threadId);
    }
    if (source && source.app !== 't3') return;
    try { await this.checkT3Access(threadId, fresh); }
    catch {
      this.sourcesByThread.delete(threadId);
      this.threads.delete(threadId);
      this.threadSource.delete(threadId);
      throw new HttpError(404, 'Thread is not allowed.', 'not_allowed');
    }
  }

  async lookupThread(threadId: string): Promise<AttentionThread | undefined> {
    await this.assertAccessible(threadId);
    if (this.threads.has(threadId)) return this.threads.get(threadId);
    await this.refreshThreads().catch(() => []);
    return this.threads.get(threadId);
  }

  async sourceForThread(threadId: string, fresh = false): Promise<AttentionSource> {
    const thread = await this.lookupThread(threadId);
    if (!thread) throw new Error('Unknown thread');
    if (fresh) {
      await this.assertAccessible(threadId, true);
      const source = (await this.threadSource.get(threadId)!.getSource(threadId)).source;
      await this.assertAccessible(threadId);
      this.sourcesByThread.set(threadId, {source, at: Date.now()});
      return source;
    }
    return this.fetchSource(thread);
  }

  /** Which source owns this thread; used by edit and send. */
  sourceFor(threadId: string): ReviewSource | undefined {
    return this.threadSource.get(threadId);
  }

  private async refreshThreads(): Promise<AttentionThread[]> {
    if (this.threadsPromise) return this.threadsPromise;
    this.threadsPromise = (async () => {
      const results = await Promise.allSettled(
        this.sources.map(async (source) => ({
          source,
          threads: await source.listAttention(),
        })),
      );
      const list: AttentionThread[] = [];
      const seen = new Set<string>();
      const failures: unknown[] = [];
      for (const result of results) {
        if (result.status === 'rejected') {
          failures.push(result.reason);
          continue;
        }
        for (const thread of result.value.threads) {
          // The same id from two sources is a configuration mistake; keep the first.
          if (seen.has(thread.threadId)) continue;
          seen.add(thread.threadId);
          this.threads.set(thread.threadId, thread);
          this.threadSource.set(thread.threadId, result.value.source);
          list.push(thread);
        }
      }
      if (results.length > 0 && results.every((result) => result.status === 'rejected')) {
        throw failures[0] instanceof Error ? failures[0] : new Error('no review source is reachable');
      }
      if (failures.length > 0) {
        console.warn(`[inbox] ${failures.length} review source(s) failed: ${errorMessage(failures[0])}`);
      }
      return list;
    })().finally(() => {
      this.threadsPromise = null;
    });
    return this.threadsPromise;
  }

  private async fetchSource(thread: AttentionThread): Promise<AttentionSource> {
    await this.assertAccessible(thread.threadId);
    const cached = this.sourcesByThread.get(thread.threadId);
    if (cached && Date.now() - cached.at < SOURCE_TTL_MS) {
      if (thread.app === 't3' && thread.attention === 'plan' && cached.source.kind === 'reply') thread.attention = 'report';
      return cached.source;
    }
    const loading = this.sourcePromises.get(thread.threadId);
    if (loading) return loading;

    const source = this.threadSource.get(thread.threadId) ?? this.sources[0];
    if (!source) throw new Error(`No review source for ${thread.threadId}`);
    const promise = source
      .getSource(thread.threadId)
      .then(async (detail) => {
        await this.assertAccessible(thread.threadId);
        const value = detail.source;
        if (thread.app === 't3' && thread.attention === 'plan' && value.kind === 'reply') thread.attention = 'report';
        this.sourcesByThread.set(thread.threadId, { source: value, at: Date.now() });
        return value;
      })
      .catch((error: unknown) => {
        if (cached && (!this.checkT3Access || source.app !== 't3')) {
          console.warn(
            `[inbox] source refresh failed for ${redactSecrets(thread.title)}, using cached source: ${errorMessage(error)}`,
          );
          return cached.source;
        }
        throw error;
      })
      .finally(() => {
        this.sourcePromises.delete(thread.threadId);
      });
    this.sourcePromises.set(thread.threadId, promise);
    return promise;
  }

  private sameDeck(a: Deck, b: Deck): boolean {
    if (a.sourceMessageId !== b.sourceMessageId || a.sourceVersion !== b.sourceVersion || a.headline !== b.headline) return false;
    if (a.attention !== b.attention || a.title !== b.title) return false;
    if (a.points.length !== b.points.length) return false;
    return a.points.every((point, index) => {
      const other = b.points[index];
      return (
        point.kind === other.kind &&
        point.glance === other.glance &&
        point.quote === other.quote &&
        point.risk === other.risk &&
        point.questionId === other.questionId &&
        point.flag === other.flag &&
        point.why === other.why &&
        point.changed === other.changed &&
        point.anchor === other.anchor &&
        JSON.stringify(point.options ?? []) === JSON.stringify(other.options ?? [])
      );
    });
  }

  /**
   * Add linked notes to a desk thread before the reviewer sees it. The search
   * query is the thread title, the notes are evidence only, and a failed search
   * simply means no note-backed flag.
   */
  private async enrichSource(thread: AttentionThread, source: AttentionSource): Promise<AttentionSource> {
    if (!this.notes || source.app !== 't3' || (source.evidence?.notes?.length ?? 0) > 0) {
      return source;
    }
    const key = `${thread.threadId}\u0000${source.sourceMessageId}`;
    const cached = this.notesCache.get(key);
    if (cached) return cached;
    let notes: { title: string; text: string; url?: string }[] = [];
    try {
      const hits = await this.notes.search(thread.title, 3);
      notes = hits
        .filter((hit) => hit.text.trim().length > 0)
        .slice(0, 3)
        .map((hit) => ({ title: hit.title, text: hit.text, ...(hit.url ? { url: hit.url } : {}) }));
    } catch {
      notes = [];
    }
    const enriched: AttentionSource =
      notes.length > 0 ? { ...source, evidence: { ...source.evidence, notes } } : source;
    this.notesCache.set(key, enriched);
    return enriched;
  }

  /** Demo fixture decks always win over an older on-disk copy. */
  private refreshPrecomputed(
    threads: AttentionThread[],
    sources: Map<string, AttentionSource | undefined>,
  ): void {
    if (!this.precomputed) return;
    for (const thread of threads) {
      const precomputed = this.precomputed.get(thread.threadId);
      const source = sources.get(thread.threadId);
      if (!precomputed || !source) continue;
      const fresh = this.revisions.annotate(
        thread.threadId,
        deckFromPrecomputed(precomputed, redactPublic(thread), displayedSource(source)),
      );
      const cached = this.decks.getForThread(thread.threadId);
      if (!cached || !this.sameDeck(cached, fresh)) this.decks.put(fresh);
    }
  }

  private validDeck(thread: AttentionThread, source: AttentionSource): Deck | undefined {
    const version = sourceVersion(source.sourceMessageId, redactSourceText(source.text));
    const byThread = this.decks.getForThread(thread.threadId);
    if (byThread?.sourceVersion === version && byThread.sourceMessageId === source.sourceMessageId) return byThread;
    const bySource = this.decks.getForSource(source.sourceMessageId);
    if (bySource?.threadId === thread.threadId && bySource.sourceVersion === version) {
      this.decks.adopt(bySource);
      return bySource;
    }
    return undefined;
  }

  /**
   * One in-flight build per (thread, source message). Keying by thread alone
   * would hand a caller a build for an older reply while the thread moved on;
   * keying by source alone would mix two threads' titles. Concurrent callers
   * asking for the same source share this promise.
   */
  private buildKey(threadId: string, sourceMessageId: string): string {
    return `${threadId}\u0000${sourceMessageId}`;
  }

  private ensureBuild(thread: AttentionThread, source: AttentionSource): Promise<Deck> {
    const key = this.buildKey(thread.threadId, sourceVersion(source.sourceMessageId, redactSourceText(source.text)));
    const existing = this.builds.get(key);
    if (existing) return existing;

    const run = this.queue.then(async () => {
      const runStarted = Date.now();
      await this.assertAccessible(thread.threadId);
      const enriched = displayedSource(await this.enrichSource(thread, source));
      const precomputed = this.precomputed?.get(thread.threadId);
      const built = precomputed
        ? deckFromPrecomputed(precomputed, redactPublic(thread), enriched)
        : await buildDeck(this.splitter, redactPublic(thread), enriched);
      const deck = this.revisions.annotate(thread.threadId, built);
      this.decks.put(deck);
      console.info(
        `[inbox] deck for ${redactSecrets(thread.title)}: ${deck.points.length} points via ${deck.splitter} in ${Date.now() - runStarted}ms`,
      );
      void this.maybeNotify(thread, source, deck);
      return deck;
    });

    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    this.builds.set(key, run);
    const cleanup = () => {
      if (this.builds.get(key) === run) this.builds.delete(key);
    };
    void run.then(cleanup, cleanup);
    return run;
  }

  isBuilding(threadId: string): boolean {
    const prefix = `${threadId}\u0000`;
    return [...this.builds.keys()].some((key) => key.startsWith(prefix));
  }

  /**
   * GET /api/deck semantics: wait=false returns `pending` while a build runs,
   * wait=true builds if needed (used by preview/send/phone).
   */
  async getDeck(threadId: string, wait: boolean): Promise<DeckLookup> {
    const thread = await this.lookupThread(threadId);
    if (!thread) return { status: 'missing' };
    const source = await this.fetchSource(thread);
    if (this.precomputed?.has(thread.threadId)) {
      const precomputed = this.precomputed.get(thread.threadId)!;
      const fresh = this.revisions.annotate(
        thread.threadId,
        deckFromPrecomputed(precomputed, redactPublic(thread), displayedSource(source)),
      );
      const cached = this.decks.getForThread(thread.threadId);
      if (!cached || !this.sameDeck(cached, fresh)) this.decks.put(fresh);
      void this.maybeNotify(thread, source, fresh);
      return { status: 'ready', deck: fresh };
    }
    const cached = this.validDeck(thread, source);
    if (cached) {
      void this.maybeNotify(thread, source, cached);
      return { status: 'ready', deck: cached };
    }

    const key = this.buildKey(thread.threadId, sourceVersion(source.sourceMessageId, redactSourceText(source.text)));
    if (wait) {
      const deck = await (this.builds.get(key) ?? this.ensureBuild(thread, source));
      await this.assertAccessible(threadId);
      return { status: 'ready', deck };
    }

    if (!this.builds.has(key)) {
      void this.ensureBuild(thread, source).catch((error: unknown) => {
        console.warn(`[inbox] deck build failed for ${redactSecrets(thread.title)}: ${errorMessage(error)}`);
      });
    }
    return { status: 'pending' };
  }

  matchesNotifiedDeck(threadId: string, deck: Deck, source: AttentionSource, version?: string): boolean {
    return this.notifiedDecks.matches(threadId, deck, source, version);
  }

  private maybeNotify(thread: AttentionThread, source: AttentionSource, deck: Deck): Promise<void> {
    if (thread.kind === 'working') return Promise.resolve();
    const id = source.sourceMessageId;
    if (this.notified.has(id)) return Promise.resolve();
    const failureKey = `${thread.threadId}:${id}`;
    const lastFailure = this.notifyFailures.get(failureKey) ?? 0;
    if (Date.now() - lastFailure < NOTIFY_RETRY_MS) return Promise.resolve();

    const task = (async () => {
      try {
        await this.assertAccessible(thread.threadId);
        // A thread that was already reviewed gets one calm "Agent replied" message
        // instead of a second notifying card. Only live polling calls this hook.
        if (
          this.env.mode === 'live' &&
          this.telegram.mode === 'live' &&
          typeof this.telegram.onAgentReply === 'function'
        ) {
          const handled = await this.telegram.onAgentReply(redactPublic(thread), displayedSource(source), { needsYou: true });
          if (handled) {
            this.markNotified(id, failureKey);
            return;
          }
        }
        await this.telegram.onAttention(redactPublic(thread), displayedSource(source), deck);
        this.notifiedDecks.remember(thread.threadId, deck, source);
        this.markNotified(id, failureKey);
      } catch (error) {
        this.notifyFailures.set(failureKey, Date.now());
        console.warn(
          `[inbox] telegram onAttention failed for ${redactSecrets(thread.title)}: ${errorMessage(error)}`,
        );
      }
    })();
    this.notifyTasks.add(task);
    void task.finally(() => this.notifyTasks.delete(task));
    return task;
  }

  /** Remember a delivered source id and persist it (live only: dry-run posts are not real). */
  private markNotified(id: string, failureKey: string): void {
    this.notified.add(id);
    this.notifyFailures.delete(failureKey);
    if (this.telegram.mode === 'live') {
      this.notifiedSave = this.notifiedSave
        .then(() =>
          fs.promises.writeFile(
            this.notifiedFile,
            JSON.stringify([...this.notified], null, 2),
            'utf8',
          ),
        )
        .catch((error: unknown) => {
          console.warn(`[inbox] could not persist notifications: ${errorMessage(error)}`);
        });
    }
  }

  private summary(thread: AttentionThread, deck: Deck | undefined): string {
    return inboxSummary(thread, deck?.points);
  }

  /** The review was sent: remember its deck and clear its "changed" marks. */
  markReviewed(deck: Deck): void {
    const clean = clearChanges(deck);
    this.revisions.remember(clean);
    this.decks.put(clean);
  }

  /** GET /api/inbox. Also warms missing decks and posts pending Telegram alerts. */
  async listInbox(): Promise<{ items: InboxItem[]; updatedAt: string }> {
    const threads = await this.refreshThreads();
    const sourceEntries = await Promise.all(
      threads.filter((thread) => thread.kind !== 'working').map(async (thread) => {
        try {
          return [thread.threadId, await this.fetchSource(thread)] as const;
        } catch (error) {
          console.warn(
            `[inbox] no source for ${redactSecrets(thread.title)}: ${errorMessage(error)}`,
          );
          return [thread.threadId, undefined] as const;
        }
      }),
    );
    const sources = new Map(sourceEntries);
    this.refreshPrecomputed(threads, sources);

    const items = await Promise.all(
      threads.map(async (thread): Promise<InboxItem> => {
        if (thread.kind === 'working') {
          const started = thread.startedAt ? Date.parse(thread.startedAt) : NaN;
          const mins = Math.max(0, Math.floor((Date.now() - started) / 60_000));
          return {
            threadId: thread.threadId, title: thread.title, project: thread.project,
            attention: 'report', kind: 'working', app: 't3', updatedAt: thread.updatedAt,
            runId: thread.runId, startedAt: thread.startedAt,
            summary: mins > 0 ? `working ${mins} min` : 'working',
            deckReady: Boolean(thread.hasOutput || this.decks.getForThread(thread.threadId)),
            pointCount: 0, draftNotes: 0,
          };
        }
        const source = sources.get(thread.threadId);
        const deck = source ? this.validDeck(thread, source) : undefined;
        if (source && !deck) {
          void this.ensureBuild(thread, source).catch((error: unknown) => {
            console.warn(`[inbox] deck build failed for ${redactSecrets(thread.title)}: ${errorMessage(error)}`);
          });
        }
        if (source && deck) void this.maybeNotify(thread, source, deck);
        const needs = needsYouCount(deck?.points);
        const changed = deck?.points.filter((point) => point.changed).length ?? 0;
        return {
          threadId: thread.threadId,
          title: thread.title,
          project: thread.project,
          attention: thread.attention,
          summary: this.summary(thread, deck),
          updatedAt: thread.updatedAt,
          deckReady: Boolean(deck),
          pointCount: deck?.points.length ?? 0,
          draftNotes: await this.reviews.noteCount(thread.threadId),
          ...(thread.app ? { app: thread.app } : {}),
          ...(needs > 0 ? { needsYou: needs } : {}),
          ...(changed > 0 ? { changed } : {}),
        };
      }),
    );

    const authorized = await Promise.all(items.map((item) =>
      this.assertAccessible(item.threadId).then(() => true, () => false)));
    return { items: sortInbox(items.filter((_, index) => authorized[index]).map(redactPublic)), updatedAt: new Date().toISOString() };
  }
}
