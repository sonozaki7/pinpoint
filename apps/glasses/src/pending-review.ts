import type { ReviewDraft } from "../../../shared/contract";

export type PendingStatus = "saving" | "unsaved" | "storage";
export const PENDING_NOT_SAVED = "Not saved yet";
export const PENDING_STORAGE_FAILED = "Can't keep a local copy. Not saved.";
export const pendingNotice = (status?: PendingStatus) => status === "storage" ? PENDING_STORAGE_FAILED :
  status === "unsaved" ? PENDING_NOT_SAVED : undefined;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
export type PendingReview = {
  id: string;
  draft: Omit<ReviewDraft, "seen" | "revision" | "deckBinding">;
};
const MAX_RECORDS = 16;
const MAX_CHARS = 48_000;

const prefix = (scope: string) => scope + ":pending-review-v1:";

function read(scope: string, storage: Store): PendingReview[] {
  const entryPrefix = prefix(scope);
  const records: PendingReview[] = [];
  // Separate keys keep another tab's write from overwriting our local copy.
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(entryPrefix)) continue;
    const saved = storage.getItem(key);
    if (!saved) continue;
    const value = JSON.parse(saved) as Partial<PendingReview>;
    if (typeof value.id !== "string" || key !== entryPrefix + value.id ||
        typeof value.draft?.threadId !== "string" || !Array.isArray(value.draft.notes)) {
      throw new Error("Unreadable pending review");
    }
    records.push({ id: value.id, draft: value.draft });
  }
  return records.sort((a, b) => a.draft.updatedAt.localeCompare(b.draft.updatedAt));
}

export function pendingReviews(scope: string | null, storage?: Store): PendingReview[] {
  try { return scope ? read(scope, storage ?? localStorage) : []; } catch { return []; }
}

/** Keep only the anchored review content. Never evict unconfirmed words to make room. */
export function keepPendingReview(scope: string | null, draft: ReviewDraft, id: string, replaceId?: string, storage?: Store): boolean {
  if (!scope || !draft.notes.length || draft.notes.length > 100) return false;
  try {
    const disk = storage ?? localStorage;
    const { threadId, sourceMessageId, sourceVersion, updatedAt } = draft;
    const notes = draft.notes.map(({ pointId, quote, verdict, text, option, after }) =>
      ({ pointId, quote, verdict, text, option, after }));
    const record: PendingReview = { id, draft: { threadId, sourceMessageId, sourceVersion, updatedAt, notes } };
    const remaining = read(scope, disk).filter(saved => saved.id !== replaceId && saved.id !== id);
    const serialized = JSON.stringify(record);
    if (remaining.length + 1 > MAX_RECORDS ||
        serialized.length + remaining.reduce((size, saved) => size + JSON.stringify(saved).length, 0) > MAX_CHARS) return false;
    disk.setItem(prefix(scope) + id, serialized);
    // Write first; a full browser must never erase the previous instruction.
    if (replaceId && replaceId !== id) {
      try { disk.removeItem(prefix(scope) + replaceId); } catch { /* Still have both copies. */ }
    }
    return true;
  } catch { return false; }
}

/** A late reply can clear its own entry, never a newer entry or another tab's. */
export function forgetPendingReview(scope: string | null, id: string, storage?: Store): boolean {
  if (!scope) return false;
  try { (storage ?? localStorage).removeItem(prefix(scope) + id); return true; }
  catch { return false; }
}
