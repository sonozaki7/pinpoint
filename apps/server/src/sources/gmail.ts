import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { EditResult, ReviewDraft, ReviewSendInput } from '../../../../shared/contract.js';
import { assertGmailNotSent, GMAIL_CHANGED, GMAIL_OPEN, type GmailDraftSnapshot, type ReviewedDraftConnector } from '../connectors/gmail.js';
import { ConnectorError, type DraftConnector, type NoteHit, type NotesConnector } from '../connectors/types.js';
import { applyDraftEdits, sentenceSpans } from '../core/draft.js';
import { containsPrivateText, redactSourceText } from '../core/redact.js';
import { HttpError } from '../core/errors.js';
import { isFreeSentence, requirePlainSentence, requireSentence } from '../core/sentences.js';
import { editSentence } from '../core/edit.js';
import type { AttentionSource, AttentionThread } from '../core/types.js';
import { sourceVersion } from '../core/source-version.js';
import { gmailReceipt } from './receipts.js';
import type {
  ReviewSource,
  SourceDelivery,
  SourceDeliveryInput,
  SourceDetail,
  SourceEditInput,
} from './types.js';

export interface GmailDraftSourceOptions {
  drafts: DraftConnector & Partial<ReviewedDraftConnector>;
  dataDir?: string;
  /** Notion search, used only as evidence for a flag such as "notes say net-45". */
  notes?: NotesConnector;
  /** GMAIL_DRAFTS_QUERY; default "label:pinpoint". */
  query?: string;
  max?: number;
}

const THREAD_PREFIX = 'gmail:';
const DEFAULT_QUERY = 'label:pinpoint';

interface GmailReviewContext {
  dataDir: string;
  sourceVersion?: string;
  revision?: string;
  currentRevision?: (draft: ReviewDraft) => string | undefined;
  asWritten?: boolean;
}
const reviewContext = new AsyncLocalStorage<GmailReviewContext>();

export function withGmailReview<T>(
  confirmation: ReviewSendInput,
  dataDir: string,
  run: () => T,
  options: { currentRevision?: GmailReviewContext['currentRevision']; asWritten?: boolean } = {},
): T {
  return reviewContext.run({ ...confirmation, ...options, dataDir }, run);
}

function draftId(threadId: string): string {
  return threadId.startsWith(THREAD_PREFIX) ? threadId.slice(THREAD_PREFIX.length) : threadId;
}

function subjectQuery(subject: string, toName: string): string {
  const clean = subject.replace(/^(?:re|fwd|fw)\s*:\s*/gi, '').trim();
  const words = clean.split(/[^\p{L}\p{N}@.-]+/u).filter((word) => word.length > 2).slice(0, 4);
  return [...new Set([...words, toName].filter(Boolean))].join(' ');
}

/**
 * A Gmail draft an agent already wrote. One point per sentence, edited in
 * place; sending applies the stored edits to the draft and sends that draft.
 * Pinpoint never writes an email from a blank page.
 */
export class GmailDraftSource implements ReviewSource {
  readonly app = 'gmail' as const;
  private readonly drafts: GmailDraftSourceOptions['drafts'];
  private readonly dataDir: string;
  // Keep exact reviewed bytes in memory only. A missing snapshot can only be
  // reconstituted from bytes that match the reviewed digest, never the latest.
  private readonly snapshots = new Map<string, GmailDraftSnapshot>();
  private readonly notes?: NotesConnector;
  private readonly query: string;
  private readonly max: number;

  constructor(options: GmailDraftSourceOptions) {
    this.drafts = options.drafts;
    this.dataDir = options.dataDir ?? '';
    this.notes = options.notes;
    this.query = options.query?.trim() || DEFAULT_QUERY;
    this.max = options.max ?? 10;
  }

  async listAttention(): Promise<AttentionThread[]> {
    const drafts = await this.drafts.listDrafts({ query: this.query, max: this.max });
    return drafts
      .filter((draft) => draft.id.length > 0)
      .map((draft) => ({
        threadId: `${THREAD_PREFIX}${draft.id}`,
        title: draft.subject || `Draft to ${draft.toName}`,
        project: 'Gmail',
        attention: 'report' as const,
        updatedAt: draft.updatedAt,
        app: 'gmail' as const,
      }));
  }

  async getSource(threadId: string): Promise<SourceDetail> {
    const id = draftId(threadId);
    const snapshot = await this.drafts.getReviewedDraft?.(id);
    const draft = snapshot?.draft ?? await this.drafts.getDraft(id);
    const hash = snapshot?.version ?? createHash('sha256').update(draft.body).digest('hex');
    const version = snapshot ? this.versionOf(snapshot) : `gmail-${draft.id}-${hash}`;
    if (snapshot) {
      this.snapshots.delete(version);
      this.snapshots.set(version, snapshot);
      if (this.snapshots.size > 32) this.snapshots.delete(this.snapshots.keys().next().value!);
    }
    const evidence = await this.evidenceFor(draft.toName, draft.subject);
    const source: AttentionSource = {
      sourceMessageId: version,
      text: draft.body,
      kind: 'reply',
      app: 'gmail',
      ...(evidence.length > 0 ? { evidence: { notes: evidence } } : {}),
      target: {
        name: draft.toName,
        ...(snapshot?.recipient ? { recipient: snapshot.recipient } : {}),
        subject: draft.subject,
        link: draft.link,
      },
    };
    return { source, app: 'gmail' };
  }

  recipientFor(sourceId: string): string | undefined {
    const recipient = this.snapshots.get(sourceId)?.recipient;
    return recipient && !containsPrivateText(recipient) ? recipient : undefined;
  }

  async checkVersionForSend(threadId: string, version: string, dataDir: string, confirmedSourceVersion?: string): Promise<void> {
    const id = draftId(threadId);
    assertGmailNotSent(dataDir, id);
    if (!this.drafts.getReviewedDraft) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    const current = await this.drafts.getReviewedDraft(id).catch((error: unknown) => {
      if (error instanceof ConnectorError && error.status === 404) {
        throw new HttpError(409, GMAIL_CHANGED, 'changed');
      }
      throw error;
    });
    if (!current.raw || !current.recipient || containsPrivateText(current.recipient) || redactSourceText(current.draft.body) !== current.draft.body) {
      throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    }
    if (this.versionOf(current) !== version ||
        (confirmedSourceVersion !== undefined && this.displayedVersion(current) !== confirmedSourceVersion)) {
      throw new HttpError(409, GMAIL_CHANGED, 'changed');
    }
  }

  async edit(input: SourceEditInput): Promise<EditResult> {
    const failed = (error: string): EditResult => ({
      ok: false, pointId: input.point.id, before: input.before, error,
    });
    const confirmed = reviewContext.getStore()?.sourceVersion;
    const id = draftId(input.thread.threadId);
    if (!this.drafts.getReviewedDraft) return failed(GMAIL_OPEN);
    const current = await this.drafts.getReviewedDraft(id).catch(() => null);
    if (!current) return failed(GMAIL_CHANGED);
    if (!current.raw || !current.recipient || containsPrivateText(current.recipient) || redactSourceText(current.draft.body) !== current.draft.body) return failed(GMAIL_OPEN);
    if (confirmed !== undefined && confirmed !== this.displayedVersion(current)) return failed(GMAIL_CHANGED);
    try {
      if (isFreeSentence(input.point.id)) {
        requirePlainSentence(current.draft.body,
          requireSentence(current.draft.body, { pointId: input.point.id, quote: input.point.quote }));
      } else if (sentenceSpans(current.draft.body)[input.point.index - 1]?.text !== input.point.quote) {
        return failed(GMAIL_CHANGED);
      }
    } catch {
      return failed(GMAIL_CHANGED);
    }
    const result = await editSentence({
      before: input.before,
      note: input.text,
      ...(input.llm ? { llm: input.llm } : {}),
    });
    return {
      ok: result.ok,
      pointId: input.point.id,
      before: input.before,
      ...(result.after !== undefined ? { after: result.after } : {}),
      ...(result.method ? { method: result.method } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
  }

  async deliver(input: SourceDeliveryInput): Promise<SourceDelivery> {
    const id = draftId(input.thread.threadId);
    if (!this.drafts.getReviewedDraft || !this.drafts.sendReviewedDraft) {
      throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    }
    const context = reviewContext.getStore();
    if (!context?.sourceVersion) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    const version = input.deck.sourceMessageId;
    if (input.source.sourceMessageId !== version || context.sourceVersion !== input.deck.sourceVersion ||
        input.draft.sourceMessageId !== version ||
        (input.draft.notes.length && (!context.revision || context.asWritten)) ||
        (context.revision !== undefined && context.revision !== context.currentRevision?.(input.draft))) {
      throw new HttpError(409, GMAIL_CHANGED, 'changed');
    }
    const reviewed = this.snapshots.get(version) ?? await this.drafts.getReviewedDraft(id);
    const draft = reviewed.draft;
    if (draft.id !== id || this.versionOf(reviewed) !== version || draft.body !== input.source.text ||
        this.displayedVersion(reviewed) !== context.sourceVersion) {
      throw new HttpError(409, GMAIL_CHANGED, 'changed');
    }
    if (!reviewed.raw || !reviewed.recipient || containsPrivateText(reviewed.recipient) ||
        redactSourceText(draft.body) !== draft.body) {
      throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    }

    // Legacy pN notes also need exact positions; the generic legacy editor
    // searches by text and tidies whitespace on deletion. Convert their
    // positions into exact ranges before applying any edit.
    const spans = sentenceSpans(draft.body);
    const exact = {
      ...input.draft,
      notes: input.draft.notes.map((note) => {
        if (isFreeSentence(note.pointId)) {
          requirePlainSentence(draft.body, requireSentence(draft.body, note));
          return note;
        }
        if (note.after === undefined) return note;
        const point = input.deck.points.find((candidate) => candidate.kind === 'draft' && candidate.id === note.pointId);
        const span = point && spans[point.index - 1];
        if (!span || span.text !== point?.quote) throw new HttpError(409, GMAIL_CHANGED, 'changed');
        return { ...note, pointId: `s:${span.start}-${span.end}`, quote: span.text };
      }),
    };
    const edited = applyDraftEdits(draft.body, input.deck, exact);
    const sent = await this.drafts.sendReviewedDraft(reviewed, edited.text, context?.dataDir ?? this.dataDir);
    const receipt = gmailReceipt({
      to: draft.toName || input.source.target?.recipient || 'them',
      link: sent.link || draft.link,
    });
    return { delivered: 'gmail', receipt };
  }

  private versionOf(snapshot: GmailDraftSnapshot): string {
    return `gmail-${snapshot.draft.id}-${createHash('sha256').update(JSON.stringify(
      [snapshot.version, snapshot.recipient],
    )).digest('hex')}`;
  }

  private displayedVersion(snapshot: GmailDraftSnapshot): string {
    return sourceVersion(this.versionOf(snapshot), redactSourceText(snapshot.draft.body));
  }

  private async evidenceFor(toName: string, subject: string): Promise<NoteHit[]> {
    if (!this.notes) return [];
    const query = subjectQuery(subject, toName).trim();
    if (query.length === 0) return [];
    try {
      return await this.notes.search(query, 5);
    } catch {
      // Evidence is optional: no note, no flag.
      return [];
    }
  }
}
