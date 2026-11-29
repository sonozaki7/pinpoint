import type { State } from "./model";
import { pendingNotice } from "./pending-review";
import { paginateReader } from "./reader";
import { readerGlyphs } from "./reader-markdown";

export interface SentenceFeedback {
  title: string;
  source: string;
  pages: string[][];
  index: number;
}

/** A completed note is its own reading card. Never append it below a full source page. */
export function sentenceFeedback(state: State): SentenceFeedback | null {
  const selected = state.reading?.selected;
  if (state.screen !== "sentence" || !selected || state.recordingStartedAt !== null || state.transcribing || state.pendingEdit) return null;
  const note = state.notes.find(note => note.pointId === selected.pointId);
  if (!note || (note.after === undefined && !note.text && !note.option)) return null;
  const error = state.editResult?.pointId === note.pointId ? state.editResult.error : undefined;
  const problem = state.staleReview ?? error ?? pendingNotice(state.pendingReview) ??
    (state.draftCheckFailed ? "Can't check notes. Reopen the item." : undefined);
  const spoken = note.text ?? note.option;
  const sections = [
    problem,
    note.after !== undefined ? `Now: ${note.after || "line removed"}` : undefined,
    spoken ? `You said: ${spoken}` : undefined,
    `Original: ${selected.quote}`,
  ].filter((text): text is string => !!text);
  // Preserve the complete feedback text. Unsupported glyphs are spelled out;
  // no summary, ellipsis, smaller font or off-canvas overflow is introduced.
  const source = readerGlyphs(sections.join("\n\n")).replace(/[–—]/gu, "-").replace(/…/gu, "...");
  const document = paginateReader(source, { maxPx: 520, maxLines: 6, maxChars: 56, preferSentenceBreak: false });
  const pages = document.pages.map(page => page.lines.map(line => line.text));
  return { source, pages, index: Math.max(0, Math.min(pages.length - 1, state.reading?.feedbackPage ?? 0)),
    title: problem ?? state.flash?.text ?? (note.after !== undefined ? "Draft updated" : "Note kept") };
}
