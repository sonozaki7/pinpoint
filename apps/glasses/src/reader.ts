import { PANE_MAX_PX, ROW_MAX_CHARS, textWidth } from "./textfit";

/** All positions are UTF-16 offsets into the unchanged original source string. */
export interface ReaderRange { start: number; end: number }

export interface ReaderLine extends ReaderRange {
  /** Exact original characters, including any trailing whitespace or hard newline. */
  sourceText: string;
  /** Reading layout only: tabs become four spaces; a trailing hard newline is not drawn. */
  text: string;
  kind?: "heading" | "bullet" | "text" | "table" | "code";
  /** Sentence, heading, source row or code line containing this display line. */
  anchor?: ReaderRange;
  /** Two short pieces can share a stationary row without losing their individual anchors. */
  parts?: ReaderLine[];
}

export interface ReaderPage extends ReaderRange {
  index: number;
  /** Exact source slice. Joining every page's sourceText reproduces the input byte-for-byte. */
  sourceText: string;
  lines: ReaderLine[];
  /** Multi-line, stationary text. No ellipsis, summary or semantic rewriting is introduced. */
  displayText: string;
  wordCount: number;
  section?: string;
  sectionRange?: ReaderRange;
  detail?: "code" | "source";
  code?: boolean;
}

export interface ReaderDocument {
  source: string;
  pages: ReaderPage[];
}

export interface ReaderLayoutOptions {
  maxPx?: number;
  maxLines?: number;
  maxChars?: number;
  /** Some sources (Notion) use newlines as boundaries between distinct anchored blocks. */
  preserveHardBreaks?: boolean;
  /** Use the progress/header row for the heading instead of repeating it in the body. */
  headingsInHeader?: boolean;
  preferSentenceBreak?: boolean;
  shareShortRows?: boolean;
  /** Uses the same G2 firmware metrics as the other text containers by default. */
  measure?: (text: string) => number;
}

export interface ReaderOptions extends ReaderLayoutOptions {
  offset?: number;
  /** Exact match only. For repeated text, offset chooses the first occurrence at/after it. */
  quote?: string;
  wpm?: number;
}

export interface ReaderState {
  document: ReaderDocument;
  pageIndex: number;
  playing: boolean;
  nextAt: number | null;
  wpm: number;
  /** Set after the last page's dwell, or an explicit next past the last page. */
  atEnd: boolean;
}

export const READER_DEFAULT_WPM = 150;
export const READER_MIN_DWELL_MS = 2_500;
export const READER_MAX_DWELL_MS = 45_000;
export const READER_SETTLE_MS = 1_200;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const words = new Intl.Segmenter("en", { granularity: "word" });
const hardBreak = /^(?:\r\n|[\r\n\u2028\u2029])$/u;
const horizontalSpace = /^[^\S\r\n\u2028\u2029]+$/u;

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive integer`);
  return value;
}

function pace(value: number): number {
  if (!Number.isFinite(value) || value < 60 || value > 350) throw new RangeError("Reading pace must be between 60 and 350 words/minute");
  return value;
}

function shown(text: string): string {
  return text.replace(/(?:\r\n|[\r\n\u2028\u2029])$/u, "").replace(/\t/g, "    ").trimEnd();
}

function countWords(text: string): number {
  return Array.from(words.segment(text)).filter(segment => segment.isWordLike).length;
}

/** Lossless source pagination. Wrapping never drops the tail of an overlong word. */
export function paginateReader(source: string, options: ReaderLayoutOptions = {}): ReaderDocument {
  const maxPx = options.maxPx ?? PANE_MAX_PX;
  const maxLines = positiveInteger(options.maxLines ?? 5, "maxLines");
  const maxChars = positiveInteger(options.maxChars ?? ROW_MAX_CHARS, "maxChars");
  const measure = options.measure ?? textWidth;
  if (!Number.isFinite(maxPx) || maxPx <= 0) throw new RangeError("maxPx must be positive and finite");
  const units = Array.from(graphemes.segment(source), segment => ({
    text: segment.segment, start: segment.index, end: segment.index + segment.segment.length,
  }));
  const lines: ReaderLine[] = [];
  let cursor = 0;
  while (cursor < units.length) {
    const first = units[cursor]!;
    let scan = cursor;
    let fit = cursor;
    let boundary = cursor;
    let sentence = cursor;
    let explicitBreak = false;
    while (scan < units.length) {
      const unit = units[scan]!;
      if (hardBreak.test(unit.text)) { fit = scan + 1; explicitBreak = true; break; }
      const candidate = shown(source.slice(first.start, unit.end));
      const width = measure(candidate);
      if (!Number.isFinite(width) || width < 0) throw new RangeError("Text measurement must return a finite non-negative width");
      if (width > maxPx || Array.from(candidate).length > maxChars) break;
      fit = scan + 1;
      if (horizontalSpace.test(unit.text) && candidate.trim()) boundary = fit;
      if (/[.!?;:]$/u.test(unit.text) && (scan + 1 === units.length || /\s/u.test(units[scan + 1]!.text)) && width >= maxPx * .6) sentence = fit;
      scan++;
    }
    if (fit === cursor) throw new RangeError("One source grapheme cannot fit the reading layout; use a wider layout");
    let finish = fit;
    if (!explicitBreak && fit < units.length) {
      if (options.preferSentenceBreak !== false && sentence > cursor) finish = sentence;
      else if (boundary > cursor) finish = boundary;
    }
    // Invisible trailing spaces belong to this line's exact source range rather
    // than creating empty soft-wrapped pages. Hard line breaks remain explicit.
    if (!explicitBreak) {
      while (finish < units.length && horizontalSpace.test(units[finish]!.text)) finish++;
      if (finish < units.length && hardBreak.test(units[finish]!.text)) finish++;
    }
    const end = units[finish - 1]!.end;
    const sourceText = source.slice(first.start, end);
    lines.push({ start: first.start, end, sourceText, text: shown(sourceText) });
    cursor = finish;
  }
  const pages: ReaderPage[] = [];
  for (let index = 0; index < lines.length; index += maxLines) {
    const group = lines.slice(index, index + maxLines);
    const start = group[0]!.start;
    const end = group[group.length - 1]!.end;
    const sourceText = source.slice(start, end);
    pages.push({ index: pages.length, start, end, sourceText, lines: group, displayText: group.map(line => line.text).join("\n"), wordCount: countWords(sourceText) });
  }
  return { source, pages };
}

export function readerPageForOffset(document: ReaderDocument, offset: number): number {
  const safe = Number.isFinite(offset) ? Math.max(0, Math.min(document.source.length, Math.trunc(offset))) : 0;
  const found = document.pages.findIndex(page => safe >= page.start && safe < page.end);
  return found >= 0 ? found : Math.max(0, document.pages.length - 1);
}

export function findReaderQuote(document: ReaderDocument, quote: string, fromOffset = 0): ReaderRange | null {
  if (!quote) return null;
  const from = Number.isFinite(fromOffset) ? Math.max(0, Math.trunc(fromOffset)) : 0;
  const start = document.source.indexOf(quote, from);
  return start < 0 ? null : { start, end: start + quote.length };
}

export function createReader(source: string, options: ReaderOptions = {}, document = paginateReader(source, options)): ReaderState {
  const quote = options.quote ? findReaderQuote(document, options.quote, options.offset) : null;
  return { document, pageIndex: readerPageForOffset(document, quote?.start ?? options.offset ?? 0), playing: false, nextAt: null, wpm: pace(options.wpm ?? READER_DEFAULT_WPM), atEnd: document.pages.length === 0 };
}

export function readerPage(state: ReaderState): ReaderPage | undefined {
  return state.document.pages[state.pageIndex];
}

/** Includes settling time and slows down unusually long identifiers/URLs. */
export function readerDwellMs(page: ReaderPage, wpm = READER_DEFAULT_WPM): number {
  pace(wpm);
  const letters = Array.from(page.displayText.replace(/\s/gu, "")).length;
  const effectiveWords = Math.max(page.wordCount, Math.ceil(letters / 7));
  return Math.max(READER_MIN_DWELL_MS, Math.min(READER_MAX_DWELL_MS, Math.ceil(effectiveWords * 60_000 / wpm + READER_SETTLE_MS)));
}

export function readerPause(state: ReaderState): ReaderState {
  return { ...state, playing: false, nextAt: null };
}

export function readerPlay(state: ReaderState, now: number): ReaderState {
  if (!Number.isFinite(now)) throw new RangeError("Reading clock must be finite");
  const page = readerPage(state);
  if (!page) return { ...readerPause(state), atEnd: true };
  return { ...state, playing: true, atEnd: false, nextAt: now + readerDwellMs(page, state.wpm) };
}

export function readerToggle(state: ReaderState, now: number): ReaderState {
  return state.playing ? readerPause(state) : readerPlay(state, now);
}

/** A changed pace gives the current page a fresh full dwell; paused reading stays paused. */
export function readerSetSpeed(state: ReaderState, wpm: number, now: number): ReaderState {
  const next = { ...state, wpm: pace(wpm) };
  if (!Number.isFinite(now)) throw new RangeError("Reading clock must be finite");
  return next.playing ? readerPlay(next, now) : readerPause(next);
}

/** Manual movement always pauses. Moving backward never creates a timer. */
export function readerMove(state: ReaderState, delta: number): ReaderState {
  if (!Number.isFinite(delta)) throw new RangeError("Page movement must be finite");
  const last = state.document.pages.length - 1;
  if (last < 0) return { ...readerPause(state), pageIndex: 0, atEnd: true };
  const wanted = state.pageIndex + Math.trunc(delta);
  return { ...readerPause(state), pageIndex: Math.max(0, Math.min(last, wanted)), atEnd: wanted > last };
}

/** One page per tick: resuming a sleeping app must not skip unread pages. */
export function readerTick(state: ReaderState, now: number): ReaderState {
  if (!Number.isFinite(now)) throw new RangeError("Reading clock must be finite");
  if (!state.playing || state.nextAt === null || now < state.nextAt) return state;
  const next = state.document.pages[state.pageIndex + 1];
  if (!next) return { ...readerPause(state), atEnd: true };
  return { ...state, pageIndex: state.pageIndex + 1, atEnd: false, nextAt: now + readerDwellMs(next, state.wpm) };
}
