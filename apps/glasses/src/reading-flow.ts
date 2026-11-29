import { sentenceFeedback } from "./sentence-feedback";
import type { State } from "./model";
import { sameSource, versionOf } from "./versions";
import { createReader, readerDwellMs, readerMove, readerPage, readerPause, readerPlay, readerTick, readerToggle, type ReaderLine, type ReaderRange, type ReaderState } from "./reader";
import { paginateMarkdown } from "./reader-markdown";

export const READER_LAYOUT = { maxPx: 524, maxLines: 6, maxChars: 60, headingsInHeader: true, preferSentenceBreak: false, shareShortRows: true };
export const OUTLINE_LEAD_MS = 4_000;
export const READER_CONTROLS_MS = 3_200;
export const READER_LEAD_IN_MS = 900;

export interface Sentence extends ReaderRange {
  pointId: string;
  quote: string;
  exactPoint: boolean;
  flagged: boolean;
  heading?: boolean;
}

export interface ReadingView {
  reader: ReaderState;
  full: boolean;
  threadId: string;
  sourceMessageId: string;
  sourceVersion?: string;
  shown: number[];
  sections: Section[];
  outlineFocus: number;
  outlineUntil: number | null;
  controlsUntil: number | null;
  selected: Sentence | null;
  /** Independent page within a completed note/edit; never a source offset. */
  feedbackPage?: number;
  /** Return to the same projected page after viewing raw text or code. */
  projection?: ReaderState;
}

export interface Section {
  title: string;
  first: number;
  pages: number;
  flagged: boolean;
  range: ReaderRange;
}

function sectionList(view: ReadingView, state: State): Section[] {
  if (view.reader.document.pages.length < 5) return [];
  const flagged = sentencesForReading({ ...state, reading: view }).filter(sentence => sentence.flagged);
  const sections: Section[] = [];
  for (const page of view.reader.document.pages) {
    if (!page.section || !page.sectionRange) continue;
    const range = page.sectionRange;
    const last = sections.at(-1);
    const needsLook = flagged.some(sentence => page.lines.some(line => lineSelected(line, sentence)));
    if (last?.range.start === range.start) {
      last.pages++;
      last.flagged ||= needsLook;
    } else {
      sections.push({ title: page.section, first: page.index, pages: 1, flagged: needsLook, range });
    }
  }
  return sections;
}

function showPage(view: ReadingView, reader: ReaderState): ReadingView {
  return { ...view, reader, shown: view.projection || view.shown.includes(reader.pageIndex) ? view.shown : [...view.shown, reader.pageIndex] };
}

export function readerTimeMs(view: ReadingView): number {
  return OUTLINE_LEAD_MS + READER_LEAD_IN_MS + view.reader.document.pages
    .reduce((total, page) => total + readerDwellMs(page, view.reader.wpm), 0);
}

export function readerWords(view: ReadingView): number {
  return view.reader.document.source.replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1").trim()
    .split(/\s+/u).filter(word => /[\p{L}\p{N}]/u.test(word)).length;
}

export function showOutline(state: State, startAt?: number): State {
  const view = state.reading;
  if (!view?.sections.length) return state;
  const paused = pauseReading(view.projection ? closeSource(state) : state);
  const reading = paused.reading!;
  const active = reading.sections.findIndex(section => reading.reader.pageIndex >= section.first && reading.reader.pageIndex < section.first + section.pages);
  return { ...paused, screen: "outline", reading: { ...reading, selected: null,
    outlineFocus: Math.max(0, active), outlineUntil: startAt === undefined ? null : startAt + OUTLINE_LEAD_MS } };
}

export function moveOutline(state: State, delta: number): State {
  const view = state.reading;
  if (!view) return state;
  return { ...state, reading: { ...view, outlineUntil: null,
    outlineFocus: Math.min(view.sections.length - 1, Math.max(0, view.outlineFocus + delta)) } };
}

export function openSection(state: State, now: number, auto = false): State {
  const view = state.reading;
  if (!view || state.worn === false || (auto && (view.outlineUntil === null || now < view.outlineUntil))) return state;
  const index = auto ? 0 : view.sections[view.outlineFocus]?.first ?? 0;
  const reader = readerPlay({ ...view.reader, pageIndex: index }, now + READER_LEAD_IN_MS);
  return { ...state, screen: "reader", reading: { ...showPage(view, reader), outlineUntil: null, controlsUntil: now + READER_CONTROLS_MS } };
}

export function unseenPages(state: State): number {
  const view = state.reading;
  return view ? Math.max(0, (view.projection ?? view.reader).document.pages.length - view.shown.length) : 0;
}

/** Read the original version of the work, never an AI-generated replacement summary. */
export function startReading(state: State, restart = false, autoAt?: number, openOutline = false): State {
  const deck = state.deck;
  if (!deck || state.recordingStartedAt !== null || state.sending || state.reviewKind === "catch-up") return state;
  const full = typeof deck.sourceText === "string" && deck.sourceText.trim().length > 0;
  const source = full ? deck.sourceText! : deck.points.map(p => p.quote).join("\n\n");
  if (!source.trim()) return state;
  const old = state.reading;
  const wpm = state.readingWpm;
  const projected = old?.projection ?? old?.reader;
  const matched = !!old && old.threadId === deck.threadId && sameSource(deck, old) && projected?.document.source === source;
  const reusable = !restart && matched;
  let reader = reusable
    ? { ...readerPause(projected!), atEnd: false, wpm }
    : createReader(source, { ...READER_LAYOUT, wpm }, paginateMarkdown(source, { ...READER_LAYOUT, preserveHardBreaks: state.reviewApp === "notion" }));
  const view: ReadingView = {
    reader, full, threadId: deck.threadId, sourceMessageId: deck.sourceMessageId, sourceVersion: versionOf(deck),
    selected: null, shown: matched ? old!.shown : [], outlineFocus: 0, outlineUntil: null, controlsUntil: null,
    sections: [],
  };
  view.sections = reusable ? old!.sections : sectionList(view, state);
  const next: State = { ...state, screen: "reader", reading: view, ask: null, askLoading: false };
  if (openOutline && view.sections.length) return showOutline(next, state.worn !== false ? autoAt : undefined);
  if (autoAt !== undefined && state.worn !== false) reader = readerPlay(reader, autoAt + READER_LEAD_IN_MS);
  return { ...next, reading: { ...showPage(view, reader), controlsUntil: autoAt === undefined ? null : autoAt + READER_CONTROLS_MS } };
}

export function pauseReading(state: State): State {
  const view = state.reading;
  return view && (view.reader.playing || view.outlineUntil !== null)
    ? { ...state, reading: { ...view, reader: readerPause(view.reader), outlineUntil: null, controlsUntil: null } } : state;
}

export function toggleReading(state: State, now: number): State {
  return state.screen === "reader" && state.reading && !state.reading.projection && state.worn !== false
    ? { ...state, reading: { ...state.reading, reader: readerToggle(state.reading.reader, now), controlsUntil: now + READER_CONTROLS_MS } } : state;
}

export function moveReading(state: State, delta: number): State {
  if (!state.reading) return state;
  const reader = readerMove(state.reading.reader, delta);
  const moved = { ...state, reading: showPage(state.reading, reader) };
  return reader.atEnd && !state.reading.projection && state.screen === "reader"
    ? showDecisions(moved) : moved;
}

export function tickReading(state: State, now: number): State {
  if (state.screen !== "reader" || !state.reading || state.worn === false) return state;
  const reader = readerTick(state.reading.reader, now);
  if (reader === state.reading.reader) return state;
  const ticked = { ...state, reading: showPage(state.reading, reader) };
  return reader.atEnd ? showDecisions(ticked) : ticked;
}

export function showDecisions(state: State): State {
  if (!state.reading) return state;
  const read = state.reading.projection ? closeSource(state) : pauseReading(state);
  return { ...read, screen: "decision", decisionFocus: 0, flash: null };

}

export function showSource(state: State): State {
  const view = state.reading;
  if (!view || view.projection) return state;
  const page = readerPage(view.reader);
  const offset = page?.lines[0]?.start ?? page?.start ?? 0;
  const document = paginateMarkdown(view.reader.document.source, READER_LAYOUT, true);
  const reader = createReader(document.source, { offset, wpm: state.readingWpm }, document);
  return { ...state, screen: "source", reading: { ...view, reader, projection: readerPause(view.reader), selected: null } };
}

export function closeSource(state: State): State {
  const view = state.reading;
  if (!view?.projection) return state;
  return { ...state, screen: "reader", reading: { ...view, reader: view.projection, projection: undefined, selected: null } };
}

function matchingSource(state: State): state is State & { reading: ReadingView; deck: NonNullable<State["deck"]> } {
  return !!state.reading && !!state.deck && state.reading.threadId === state.deck.threadId &&
    sameSource(state.deck, state.reading) &&
    (!state.reading.full || state.reading.reader.document.source === state.deck.sourceText);
}

/** When the original output is missing, never manufacture offsets into the assembled excerpts. */
export function sentencesForReading(state: State): Sentence[] {
  if (!matchingSource(state)) return [];
  const { reading, deck } = state;
  const source = reading.reader.document.source;
  const flagged = (p: typeof deck.points[number]) => Boolean(p.flag || p.risk === "high" || p.changed || p.kind === "risk");
  if (!reading.full) {
    let start = 0;
    return deck.points.flatMap(point => {
      const end = start + point.quote.length;
      const sentence = { start, end, quote: point.quote, pointId: point.id, exactPoint: true, flagged: flagged(point) };
      start = end + 2;
      return point.quote.trim() ? [sentence] : [];
    });
  }
  const seen = new Set<string>();
  // Assign each deck point to its ordered occurrence so an identical sentence earlier or later
  // cannot send the note to the wrong block (particularly important for Notion).
  let cursor = 0;
  const points = deck.points.flatMap(point => {
    if (!point.quote) return [];
    const start = source.indexOf(point.quote, cursor);
    if (start < 0) return [];
    const end = start + point.quote.length;
    cursor = start + 1;
    return [{ point, start, end }];
  });
  const result: Sentence[] = [];
  for (const { lines } of reading.reader.document.pages) for (const line of lines.flatMap(line => line.parts ?? [line])) {
    if (line.kind === "code" && !reading.projection) continue;
    const range = line.anchor ?? line;
    const raw = source.slice(range.start, range.end);
    if (!raw.trim() || (reading.projection && /^\s*(?:`{3,}|~{3,})/u.test(raw))) continue;
    const prefix = !reading.projection ? /^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/u.exec(raw) : null;
    const start = range.start + (prefix ? prefix[0].length : raw.length - raw.trimStart().length);
    const end = range.start + raw.trimEnd().length;
    if (end <= start) continue;
    const key = `s:${start}-${end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const match = points.find(p => (p.start === start && p.end === end) || (p.start === range.start && p.end === end));
    const needsReview = match ? flagged(match.point) : points.some(p => p.start < end && p.end > start && flagged(p.point));
    result.push({
      start, end, pointId: match?.point.id ?? key,
      quote: source.slice(start, end), exactPoint: Boolean(match), flagged: needsReview, heading: line.kind === "heading",
    });
  }
  return result;
}

function overlaps(a: ReaderRange, b: ReaderRange): boolean {
  return a.start < b.end && a.end > b.start;
}

export function sentenceOnPage(state: State): Sentence | null {
  const page = state.reading && readerPage(state.reading.reader);
  if (!page) return null;
  const visible = sentencesForReading(state).filter(sentence => page.lines.some(line => lineSelected(line, sentence)));
  return visible.find(sentence => sentence.flagged) ?? visible.find(sentence => !sentence.heading) ?? visible[0] ?? null;
}

export function beginPicking(state: State): State {
  if (!state.reading) return state;
  const selected = sentenceOnPage(state);
  return selected
    ? { ...state, screen: "sentence", reading: { ...state.reading, reader: readerPause(state.reading.reader), selected, feedbackPage: 0 }, flash: null }
    : pauseReading(state);
}

export function moveSentence(state: State, delta: number): State {
  const view = state.reading;
  if (!view?.selected || state.recordingStartedAt !== null || state.transcribing || state.pendingEdit) return state;
  const feedback = sentenceFeedback(state);
  if (feedback && feedback.pages.length > 1) return { ...state, reading: { ...view,
    feedbackPage: Math.max(0, Math.min(feedback.pages.length - 1, feedback.index + delta)) } };
  const all = sentencesForReading(state);
  const current = all.findIndex(sentence => sentence.start === view.selected?.start && sentence.end === view.selected?.end);
  if (current < 0) return state;
  const selected = all[Math.max(0, Math.min(all.length - 1, current + delta))];
  if (!selected || selected === all[current]) return state;
  // Find the page that actually paints this sentence, even when its preceding formatting is hidden.
  const reader = view.reader;
  const pageIndex = reader.document.pages.findIndex(page => page.lines.some(line => lineSelected(line, selected)));
  return {
    ...state, reading: { ...showPage(view, { ...reader, pageIndex: pageIndex < 0 ? reader.pageIndex : pageIndex }), selected, feedbackPage: 0 }, flash: null,
  };
}

export function finishPicking(state: State, now?: number): State {
  const view = state.reading;
  if (!view) return state;
  const screen = view.projection ? "source" : "reader";
  const result: State = { ...state, screen, reading: { ...view, selected: null }, recordingStartedAt: null, transcribing: false, flash: null };
  return screen === "reader" && now !== undefined && !state.pendingEdit ? toggleReading(result, now) : result;
}

export function lineSelected(line: ReaderLine, selected: ReaderRange | null | undefined): boolean {
  return !!selected && (line.parts ?? [line]).some(part => overlaps(part.anchor ?? part, selected));
}

/** Optional point-list escape hatch; the main reader does not rely on quote-backed deck points. */
export function readingPoints(state: State): number[] {
  if (!matchingSource(state)) return [];
  const page = readerPage(state.reading.reader);
  if (!page) return [];
  const source = state.reading.reader.document.source;
  return state.deck.points.flatMap((point, index) => {
    if (!point.quote) return [];
    let at = source.indexOf(point.quote);
    while (at >= 0) {
      if (page.lines.some(line => lineSelected(line, { start: at, end: at + point.quote.length }))) return [index];
      at = source.indexOf(point.quote, at + 1);
    }
    return [];
  });
}

export function reviewReadingPoint(state: State, index: number): State {
  if (!readingPoints(state).includes(index)) return state;
  return { ...pauseReading(state), screen: "review", focus: index, routineOpen: true, ask: null, askLoading: false, editResult: null };
}

export interface ReadingSuspension {
  paused: ReadingView;
  screen: "reader" | "outline";
  remaining: number;
  remainingControls: number;
}

/** A genuine hide freezes the dwell, not the page location. Rings/menus do not create a resume ticket. */
export function suspendReading(state: State, now: number): { state: State; resume?: ReadingSuspension } {
  const view = state.reading;
  const screen = state.screen;
  if (!view || (screen !== "reader" && screen !== "outline")) return { state: pauseReading(state) };
  const due = screen === "outline" ? view.outlineUntil : view.reader.nextAt;
  const paused = pauseReading(state);
  return due == null ? { state: paused } : { state: paused, resume: {
    paused: paused.reading!, screen, remaining: Math.max(200, due - now),
    remainingControls: Math.max(0, (view.controlsUntil ?? now) - now),
  } };
}

export function resumeReading(state: State, ticket: ReadingSuspension | undefined, now: number): State {
  if (!ticket || state.reading !== ticket.paused || state.screen !== ticket.screen || state.worn === false) return state;
  const view = ticket.paused;
  return ticket.screen === "outline" ? { ...state, reading: { ...view, outlineUntil: now + ticket.remaining } }
    : { ...state, reading: { ...view, reader: { ...view.reader, playing: true, nextAt: now + ticket.remaining },
      controlsUntil: now + ticket.remainingControls } };
}
