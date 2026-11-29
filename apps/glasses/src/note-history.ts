import type { SavedDraft } from "./model";

type NoteStore = Pick<Storage, "getItem" | "setItem">;

export function readNoteHistory(key: string, storage?: NoteStore): SavedDraft[] {
  try {
    const data: unknown = JSON.parse((storage ?? localStorage).getItem(key) ?? "[]");
    return Array.isArray(data) ? data.filter((item): item is SavedDraft =>
      item && Array.isArray(item.notes) && Array.isArray(item.seen) &&
      item.notes.every((note: unknown) => !!note && typeof note === "object" && "pointId" in note)) : [];
  } catch {
    return [];
  }
}

/** A failed local write must not cause us to replace the only saved copy on the desk. */
export function storeNoteHistory(key: string, history: readonly SavedDraft[], storage?: NoteStore): boolean {
  try {
    if (history.length) (storage ?? localStorage).setItem(key, JSON.stringify(history));
    return true;
  } catch {
    return false;
  }
}
