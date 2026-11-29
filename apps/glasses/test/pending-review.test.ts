import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetPendingReview, keepPendingReview, pendingReviews } from "../src/pending-review";
import type { ReviewDraft } from "../../../shared/contract";

const draft: ReviewDraft = {
  threadId: "fixture", sourceMessageId: "message-1", sourceVersion: "version-1", seen: ["p1"],
  updatedAt: "2026-01-01", revision: "not needed locally", deckBinding: "not needed locally",
  notes: [{ pointId: "p1", quote: "The visible sentence.", verdict: "answer", option: "Keep the title." }],
};
function store() {
  const values = new Map<string, string>();
  return { get length() { return values.size; }, key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v),
    removeItem: (k: string) => void values.delete(k) };
}

test("pending copy retains the instruction, anchor and version but no desk-only fields", () => {
  const disk = store();
  assert.equal(keepPendingReview("scope", draft, "first", undefined, disk), true);
  const copy = pendingReviews("scope", disk)[0];
  assert.deepEqual(copy?.draft.notes, draft.notes);
  assert.equal(copy?.draft.sourceVersion, draft.sourceVersion);
  for (const field of ["seen", "revision", "deckBinding"]) assert.ok(!Object.hasOwn(copy!.draft, field));
  assert.deepEqual(pendingReviews("another desk", disk), []);
  assert.equal(forgetPendingReview("scope", "first", disk), true);
  assert.deepEqual(pendingReviews("scope", disk), []);
});

test("late confirmation cannot clear changed words, another version, or another tab's note", () => {
  const disk = store();
  keepPendingReview("scope", draft, "first", undefined, disk);
  const next = { ...draft, notes: [{ ...draft.notes[0]!, option: "Use the shorter one." }] };
  keepPendingReview("scope", next, "peer", undefined, disk);
  keepPendingReview("scope", { ...next, sourceVersion: "version-2" }, "other-version", undefined, disk);
  keepPendingReview("scope", next, "updated-in-first-tab", "first", disk);
  forgetPendingReview("scope", "first", disk);
  assert.deepEqual(pendingReviews("scope", disk).map(entry => entry.id), ["peer", "other-version", "updated-in-first-tab"]);
});

test("quota and record limits never evict unresolved spoken words", () => {
  const disk = store();
  for (let i = 0; i < 16; i++) assert.equal(keepPendingReview("scope", draft, `entry-${i}`, undefined, disk), true);
  assert.equal(keepPendingReview("scope", draft, "too-many", undefined, disk), false);
  assert.equal(keepPendingReview("scope", draft, "new-id", "entry-0", { ...disk, setItem() { throw new Error("quota"); } }), false);
  assert.deepEqual(pendingReviews("scope", disk).map(entry => entry.id), Array.from({ length: 16 }, (_, i) => `entry-${i}`));
});
