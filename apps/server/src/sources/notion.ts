import { createHash } from 'node:crypto';
import type { Note, Point } from '../../../../shared/contract.js';
import type { ReviewConnector, ReviewPage } from '../connectors/types.js';
import { NOTION_UNCONFIRMED, NotionWriteRefusedError } from '../connectors/notion.js';
import { HttpError, ReviewNotSentError } from '../core/errors.js';
import { isFreeSentence, requireSentence, requireSentenceBlock, validateSentenceDraft } from '../core/sentences.js';
import { oneLine } from '../core/text.js';
import type { AttentionSource, AttentionThread } from '../core/types.js';
import { notionReceipt } from './receipts.js';
import type {
  ReviewSource,
  SourceDelivery,
  SourceDeliveryInput,
  SourceDetail,
} from './types.js';

export interface NotionReviewSourceOptions {
  notion: ReviewConnector;
  /** A short page name may still need clipping for the receipt (<= 30 chars). */
  maxTitleChars?: number;
}

const THREAD_PREFIX = 'notion:';

/** A page title's first segment: "Launch post: Pinpoint 1.0" -> "Launch post". */
function shortName(title: string, max = 28): string {
  const head = title.split(/\s*[|:—–]\s*/)[0]?.trim() || title.trim();
  return head.length > max ? `${head.slice(0, Math.max(1, max - 3)).trimEnd()}...` : head;
}

function pageId(threadId: string): string {
  return threadId.startsWith(THREAD_PREFIX) ? threadId.slice(THREAD_PREFIX.length) : threadId;
}

function commentBody(note: Note): string {
  const label = note.verdict === 'object' ? 'Change' : 'Note';
  const text = (note.option ?? note.text ?? '').trim() || 'Reviewed.';
  return `${label}: ${text} — via Pinpoint (G2)`;
}

/**
 * A Notion page waiting for review. Points are anchored to the block that
 * contains their quote, so each note becomes a comment on that exact block;
 * on send the page's status becomes "Changes requested" (or "Approved" when
 * the review has no notes).
 */
export class NotionReviewSource implements ReviewSource {
  readonly app = 'notion' as const;
  private readonly notion: ReviewConnector;
  private readonly maxTitleChars: number;

  constructor(options: NotionReviewSourceOptions) {
    this.notion = options.notion;
    this.maxTitleChars = options.maxTitleChars ?? 28;
  }

  async listAttention(): Promise<AttentionThread[]> {
    const pages = await this.notion.listReviewPages();
    return pages.map((page) => ({
      threadId: `${THREAD_PREFIX}${page.id}`,
      title: page.title,
      project: 'Notion',
      attention: 'report' as const,
      updatedAt: page.updatedAt,
      app: 'notion' as const,
    }));
  }

  async getSource(threadId: string): Promise<SourceDetail> {
    const page = await this.notion.getReviewPage(pageId(threadId));
    const text = page.blocks.map((block) => block.text).join('\n').trim();
    const hash = createHash('sha1')
      .update(JSON.stringify([page.id, page.blocks.map((block) => [block.id, block.text])]))
      .digest('hex')
      .slice(0, 12);
    const source: AttentionSource = {
      sourceMessageId: `notion-${page.id}-${hash}`,
      text,
      kind: 'reply',
      app: 'notion',
      blocks: page.blocks,
      target: {
        name: this.nameFor(page),
        link: page.url,
      },
    };
    return { source, app: 'notion' };
  }

  async deliver(input: SourceDeliveryInput): Promise<SourceDelivery> {
    const id = pageId(input.thread.threadId);
    const status = input.draft.notes.length > 0 ? 'Changes requested' : 'Approved';
    // Resolve the entire batch before the first write. Neither a fuzzy anchor
    // nor a quote found on multiple blocks is permission to choose a target.
    const comments = this.planComments(input);
    // A deck can take time to build, and other Notion users can edit a page
    // while its confirmation is open. A valid old anchor is not proof that
    // the page the person read is still the page being approved now.
    await this.requireCurrent(input);
    let confirmed = 0;
    for (const {blockId, text} of comments) {
      try {
        await this.notion.commentOnBlock(blockId, text);
        confirmed += 1;
      } catch (error) {
        const refused = error instanceof NotionWriteRefusedError;
        if (refused && confirmed === 0) throw nothingPosted('comment');
        return incomplete(input, confirmed, comments.length, [
          `Comment ${confirmed + 1} ${refused ? 'refused' : 'unconfirmed'}`,
          'Status not attempted',
        ]);
      }
    }

    if (comments.length > 0) {
      try {
        await this.requireCurrent(input);
      } catch (error) {
        // The comments already confirmed must not be repeated. In particular,
        // never approve/update the status of newly edited content just because
        // comments on the earlier snapshot happened to finish successfully.
        return incomplete(input, confirmed, comments.length, [
          error instanceof ReviewNotSentError && error.reason instanceof HttpError && error.reason.code === 'changed'
            ? 'Page changed. Status not attempted'
            : 'Page unverified. Status not attempted',
        ]);
      }
    }

    try {
      await this.notion.setReviewStatus(id, status);
    } catch (error) {
      const refused = error instanceof NotionWriteRefusedError;
      if (refused && confirmed === 0) throw nothingPosted('status');
      return incomplete(input, confirmed, comments.length, [refused ? 'Status refused' : 'Status unconfirmed']);
    }

    return {delivered:'notion',receipt:notionReceipt({
      comments:confirmed,
      failed:0,
      name:this.nameForThread(input.thread, input.source),
      status,
      link:input.source.target?.link,
    })};
  }

  private async requireCurrent(input: SourceDeliveryInput): Promise<void> {
    let current: AttentionSource;
    try {
      ({ source: current } = await this.getSource(input.thread.threadId));
    } catch {
      throw new ReviewNotSentError(new HttpError(502,
        'Could not verify Notion. Nothing posted.', 'source_error'));
    }
    if (current.sourceMessageId !== input.source.sourceMessageId ||
        current.text !== input.source.text ||
        JSON.stringify(current.blocks ?? []) !== JSON.stringify(input.source.blocks ?? [])) {
      throw new ReviewNotSentError(new HttpError(409,
        'Notion page changed. Review it again.', 'changed'));
    }
  }

  private planComments(input: SourceDeliveryInput): {blockId: string; text: string}[] {
    try {
      validateSentenceDraft(input.draft, input.source);
      const byId = new Map(input.deck.points.map((point) => [point.id, point]));
      return input.draft.notes.map((note) => {
        const body = commentBody(note);
        if (isFreeSentence(note.pointId)) {
          const span = requireSentence(input.source.text, note);
          const blockId = requireSentenceBlock(input.source.text, input.source.blocks, span);
          return {blockId, text:`"${span.quote}" — ${body}`};
        }
        const point = byId.get(note.pointId);
        const blockId = point && anchorFor(point, input.source);
        if (!blockId) throw new HttpError(409, 'No exact Notion block. Nothing posted.', 'changed');
        return {blockId, text:body};
      });
    } catch (error) {
      if (error instanceof HttpError) throw new ReviewNotSentError(error);
      throw error;
    }
  }

  private nameFor(page: ReviewPage): string {
    return shortName(page.title, this.maxTitleChars);
  }

  private nameForThread(thread: AttentionThread, source: AttentionSource): string {
    return source.target?.name ?? shortName(thread.title, this.maxTitleChars);
  }
}

function nothingPosted(action: 'comment' | 'status'): ReviewNotSentError {
  return new ReviewNotSentError(new HttpError(409, `Notion refused the ${action}. Nothing posted.`, 'notion_refused'));
}

function incomplete(input: SourceDeliveryInput, confirmed: number, total: number, details: string[]): SourceDelivery {
  const link = input.source.target?.link;
  const line = (text: string, ok: boolean) => ({app:'notion' as const,text,ok,...(link ? {link} : {})});
  return {
    delivered:'notion',
    error:NOTION_UNCONFIRMED,
    receipt:{lines:[
      ...(total ? [line(`${confirmed} of ${total} comments confirmed`,true)] : []),
      ...details.map((text) => line(text,false)),
    ]},
  };
}

/** Exported for tests: the exact line a Notion comment carries. */
export function notionCommentBody(note: Note): string {
  return commentBody(note);
}

/** Exported for tests: the block a point's note lands on. */
export function anchorFor(point: Point, source: AttentionSource): string | undefined {
  const quote = oneLine(point.quote);
  if (!quote) return undefined;
  const blocks = (source.blocks ?? []).map(({id, text}) => ({id,text:oneLine(text)})).filter((block) => block.text);
  const joined = blocks.map((block) => block.text).join(' ');
  if (joined !== oneLine(source.text)) return undefined;
  let end = 0;
  const spans = blocks.map(({id,text}) => {
    const start = end;
    end += text.length + 1;
    return {id,start,end:end-1};
  });
  let blockId: string | undefined;
  for (let at = joined.indexOf(quote); at !== -1; at = joined.indexOf(quote, at + 1)) {
    const span = spans.find(({start,end}) => at >= start && at + quote.length <= end);
    if (!span?.id || (blockId && span.id !== blockId)) return undefined;
    blockId = span.id;
  }
  return blockId;
}
