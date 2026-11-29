import type { Note, ReviewDraft } from '../../../../shared/contract.js';
import type { SourceBlock } from './types.js';
import { HttpError } from './errors.js';
import { containsPrivateText, redactSourceText } from './redact.js';
import { sourceVersion } from './source-version.js';

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

export function isFreeSentence(pointId: string): boolean {
  return pointId.startsWith('s:');
}

/** Offsets refer to the exact original, in JavaScript UTF-16 code units. */
export function requireSentence(sourceText: string, note: Pick<Note, 'pointId' | 'quote'>) {
  const match = /^s:(0|[1-9][0-9]*)-([1-9][0-9]*)$/.exec(note.pointId);
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  const quote = note.quote;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start ||
      end > sourceText.length || !quote?.trim() || sourceText.slice(start, end) !== quote) {
    throw new HttpError(409, 'Sentence changed. Open it again.', 'changed');
  }
  const segments = graphemes.segment(sourceText);
  if ((start > 0 && segments.containing(start)?.index !== start) ||
      (end < sourceText.length && segments.containing(end)?.index !== end) ||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(quote)) {
    throw new HttpError(409, 'Select a whole character.', 'changed');
  }
  return { start, end, quote };
}

export function validateSentenceDraft(
  draft: ReviewDraft,
  source: { sourceMessageId: string; text: string; blocks?: SourceBlock[]; app?: string },
  options: { requireVersion?: boolean; displayed?: boolean } = {},
): void {
  const free = draft.notes.filter((note) => isFreeSentence(note.pointId));
  if (free.length === 0) return;
  const visible = options.displayed ? source.text : redactSourceText(source.text);
  if (draft.sourceMessageId !== source.sourceMessageId ||
      ((options.requireVersion || draft.sourceVersion) &&
        draft.sourceVersion !== sourceVersion(source.sourceMessageId, visible))) {
    throw new HttpError(409, 'Output changed. Open it again.', 'changed');
  }
  for (const note of free) {
    const span = requireSentence(visible, note);
    if (source.text.slice(span.start, span.end) !== span.quote) {
      throw new HttpError(409, 'This selection hides private text.', 'changed');
    }
    if (source.app === 'gmail') requirePlainSentence(source.text, span);
    if (source.app === 'notion') requireSentenceBlock(source.text, source.blocks, span);
  }
}

/** Mail edits go through plain-text sentence segmentation, with no guessing. */
export function requirePlainSentence(text: string, span: {start: number; end: number}): void {
  const found = sentences.segment(text).containing(span.start);
  const start = found && found.index + (found.segment.length - found.segment.trimStart().length);
  const end = found && found.index + found.segment.trimEnd().length;
  if (start !== span.start || end !== span.end) {
    throw new HttpError(409, 'Select one whole email sentence.', 'changed');
  }
}

export function describeSentencePosition(sourceText: string, note: Pick<Note, 'pointId' | 'quote'>): string {
  const span = requireSentence(sourceText, note);
  let occurrence = 0;
  let total = 0;
  for (let offset = sourceText.indexOf(span.quote); offset >= 0; offset = sourceText.indexOf(span.quote, offset + 1)) {
    total += 1;
    if (offset <= span.start) occurrence += 1;
  }
  const headings = /^\s{0,3}#{1,6} +([^\r\n]+)/gm;
  const preceding = sourceText.slice(0, span.start);
  let heading: string | undefined;
  for (const match of preceding.matchAll(headings)) heading = match[1]?.replace(/\s*#+\s*$/, '').trim();
  const lastTwo = occurrence % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? 'th' :
    occurrence % 10 === 1 ? 'st' : occurrence % 10 === 2 ? 'nd' : occurrence % 10 === 3 ? 'rd' : 'th';
  return [
    ...(total > 1 ? [`${occurrence}${suffix} occurrence`] : []),
    ...(heading && !containsPrivateText(heading) ? [`under "${heading.slice(0, 100)}"`] : []),
    `source offsets ${span.start}–${span.end}`,
  ].join(', ');
}

/** Resolve by position, not text search: repeated sentences can be in different blocks. */
export function requireSentenceBlock(
  sourceText: string,
  blocks: SourceBlock[] | undefined,
  span: { start: number; end: number },
): string {
  const joined = blocks?.map((block) => block.text).join('\n') ?? '';
  if (blocks && joined.trim() === sourceText) {
    let start = -(joined.length - joined.trimStart().length);
    for (const block of blocks) {
      const end = start + block.text.length;
      if (span.start >= start && span.end <= end && block.id) return block.id;
      start = end + 1;
    }
  }
  throw new HttpError(409, "Can't find the exact Notion block.", 'changed');
}
