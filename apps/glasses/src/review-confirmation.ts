import type { Deck, Note, ReviewDraft, ReviewSendInput } from "../../../shared/contract";
import { textWidth } from "./textfit";
import { sameSource } from "./versions";

export const SAVE_WAIT = "Saving notes...";
export const SAVE_FAILED = "Notes didn't save. Nothing sent.";

/** A later request supersedes the old one, even if its reply arrives first. */
export class ReviewRevisions {
  private sequence = 0;
  private revision?: string;
  problem?: string;
  receipt?: ReviewDraft;
  problemCode?: ReviewCheckCode;
  hasNoteWrites = false;


  begin(writesNotes = true): number {
    this.hasNoteWrites ||= writesNotes;

    this.revision = undefined;
    return ++this.sequence;
  }
  resolve(ticket: number, revision?: string, problem?: string, receipt?: ReviewDraft, problemCode?: ReviewCheckCode) {
    if (ticket !== this.sequence) return false;
    this.revision = revision || undefined;
    this.problem = problem;
    this.receipt = receipt;
    this.problemCode = problemCode;
    return true;
  }
  reset(revision?: string, receipt?: ReviewDraft) {
    ++this.sequence;
    this.hasNoteWrites = false;

    this.problem = undefined;
    this.receipt = receipt;
    this.problemCode = undefined;
    this.revision = revision || undefined;
  }
  current() { return this.revision; }
}

export function gmailRecipientLines(recipient?: string): string[] {
  if (!recipient?.trim() || /[\r\n\t]/.test(recipient)) return [];
  const wrap = (separators: boolean) => {
    const rows: string[] = [];
    let line = "To: ";
    for (const char of recipient) {
      if (textWidth(line + char) > 530) {
        // Prefer an address boundary, not a cut in a name or domain label.
        const split = separators && Math.max(line.lastIndexOf("@"), line.lastIndexOf("."), line.lastIndexOf("-")) + 1;
        if (split && split >= line.length * 0.68) {
          rows.push(line.slice(0, split));
          line = line.slice(split);
        } else {
          rows.push(line);
          line = "";
        }
      }
      line += char;
    }
    rows.push(line);
    return rows;
  };
  const readable = wrap(true);
  // Eight stationary rows also fit a maximum-length address with wide glyphs.
  const fit = readable.length <= 8 ? readable : wrap(false);
  return fit.length <= 8 ? fit : [];
}

export function confirmationFor(deck: Deck, draft: ReviewDraft, revision?: string, requireRevision = false): ReviewSendInput | null {
  if (draft.threadId !== deck.threadId || !sameSource(deck, draft) || (requireRevision && !revision)) return null;
  return { sourceVersion: deck.sourceVersion, revision };
}

/** Compare what will be sent, not property ordering or server timestamps. */
export function sameReviewNotes(a: readonly Note[], b: readonly Note[]): boolean {
  return JSON.stringify(reviewContent(a)) === JSON.stringify(reviewContent(b));
}

export function reviewContent(notes: readonly Note[]) {
  return notes.map(note => [note.pointId, note.quote, note.verdict, note.text, note.option, note.after]);
}

export type ReviewCheckCode = "save_failed" | "notes_mismatch" | "version_changed" | "revision_missing" | "save_timed_out" | "review_unreadable" | "surface_changed" | "client_update_required" | "desk_update_required";

export const REVIEW_PROBLEM: Record<ReviewCheckCode, string> = {
  save_failed: "Notes didn't save. Nothing sent.",
  notes_mismatch: "Saved notes don't match. Nothing sent.",
  version_changed: "Output changed. Nothing sent.",
  revision_missing: "No save revision. Nothing sent.",
  save_timed_out: "Save timed out. Nothing sent.",
  review_unreadable: "Couldn't check saved notes. Nothing sent.",
  surface_changed: "Review paused. Nothing sent.",
  client_update_required: "Update Pinpoint on your glasses",
  desk_update_required: "Update Pinpoint on your computer",
};

export class ReviewCheckError extends Error {
  constructor(readonly code: ReviewCheckCode) { super(REVIEW_PROBLEM[code]); }
}

/** A point note's quote is the exact point already displayed; a free sentence
 * must retain its own quote. No provider-normalized text is taken on trust. */
export function verifyReviewSave(deck: Deck, expected: ReviewDraft, saved: ReviewDraft): void {
  if (!saved || saved.threadId !== expected.threadId || expected.threadId !== deck.threadId ||
      !sameSource(deck, expected) || !sameSource(deck, saved)) throw new ReviewCheckError("version_changed");
  if (!Array.isArray(saved.notes) || saved.notes.some(note => !note || typeof note.pointId !== "string")) throw new ReviewCheckError("review_unreadable");
  const anchored = expected.notes.map(note => note.quote !== undefined ? note :
    { ...note, quote: deck.points.find(point => point.id === note.pointId)?.quote });
  if (!sameReviewNotes(anchored, saved.notes)) throw new ReviewCheckError("notes_mismatch");
}

export async function waitForReviewSave(pending: Promise<void>, timeoutMs = 12_000): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new ReviewCheckError("save_timed_out")), timeoutMs);
    })]);
  } finally { clearTimeout(timeout); }
}
