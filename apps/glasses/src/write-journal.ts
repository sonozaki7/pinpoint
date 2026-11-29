import type { ReviewDraft, ReviewSendInput, ThreadMessageInput } from "../../../shared/contract";

import { reviewContent } from "./review-confirmation";

type Store = Pick<Storage, "getItem" | "setItem">;
export type WriteRecord =
  | { kind: "review"; threadId: string; requestKey: string; input: ReviewSendInput; draft: ReviewDraft; text?: undefined; notice?: string }
  | { kind: "message"; threadId: string; requestKey: string; input: ThreadMessageInput; text?: string; notice?: string }
  | { kind: "task" | "seen"; threadId?: string; requestKey: string; text?: string; notice?: string };

export const WRITE_STORAGE_FAILED = "Can't save send record. Nothing sent.";

function identity(record: WriteRecord): string {
  if (record.kind === "review") {
    // A new save revision must not unlock the same reviewed copy.
    return JSON.stringify(["review", record.threadId, record.draft.sourceVersion ?? record.draft.sourceMessageId,
      reviewContent(record.draft.notes)]);
  }
  if (record.kind === "message") {
    return record.input.intent === "approve"
      ? JSON.stringify(["approve", record.threadId, record.input.expectedSourceVersion ?? record.input.expectedMessageId])
      // Switching from Steer to Reply is only safe after a definite run_finished.
      : JSON.stringify(["message", record.threadId, words(record.text)]);
  }
  return JSON.stringify([record.kind, record.threadId ?? "", words(record.text)]);
}

const words = (text?: string) => text?.trim().replace(/\s+/g, " ") ?? "";

function read(scope: string, store: Store): WriteRecord[] {
  const saved: unknown = JSON.parse(store.getItem(scope) ?? "[]");
  if (!Array.isArray(saved)) throw new Error("Invalid send journal");
  return saved as WriteRecord[];
}

export function writeRecords(scope: string | null, store?: Store): WriteRecord[] {
  try { return scope ? read(scope, store ?? localStorage) : []; }
  catch { return []; }
}

export function sameWrite(a: WriteRecord, b: WriteRecord): boolean {
  return identity(a) === identity(b);
}

/** Reserve before fetch. If reading or writing fails, there is no dispatch. */
export function reserveWrite(scope: string | null, record: WriteRecord, store?: Store): "reserved" | "duplicate" | "unavailable" {
  if (!scope) return "unavailable";
  try {
    const storage = store ?? localStorage;
    const list = read(scope, storage);
    if (list.some(saved => sameWrite(saved, record))) return "duplicate";
    storage.setItem(scope, JSON.stringify([...list, record]));
    return "reserved";
  } catch { return "unavailable"; }
}

export async function reserveWriteAcrossScreens(scope: string | null, record: WriteRecord) {
  try {
    if (scope && typeof navigator !== "undefined" && navigator.locks?.request) {
      return await navigator.locks.request(scope, () => reserveWrite(scope, record));
    }
    return reserveWrite(scope, record);
  } catch { return "unavailable" as const; }
}

export function settleWrite(scope: string | null, record: WriteRecord, notice?: string, store?: Store): void {
  if (!scope) return;
  try {
    const storage = store ?? localStorage;
    const list = read(scope, storage);
    const index = list.findIndex(item => item.requestKey === record.requestKey && sameWrite(item, record));
    if (index < 0) return;
    if (notice) list[index] = { ...record, notice };
    else list.splice(index, 1);
    storage.setItem(scope, JSON.stringify(list));
  } catch {
    // A failed update leaves the original reservation safely locked.
  }
}

export async function settleWriteAcrossScreens(scope: string | null, record: WriteRecord, notice?: string) {
  try {
    if (scope && typeof navigator !== "undefined" && navigator.locks?.request) {
      await navigator.locks.request(scope, () => settleWrite(scope, record, notice));
    } else settleWrite(scope, record, notice);
  } catch { /* Keep the original reservation. */ }
}
