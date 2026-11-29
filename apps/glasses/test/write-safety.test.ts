import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpPinpointApi } from "../src/api";
import { knownSendError } from "../src/send-errors";

test("lost delivery is not displayed as sent", () => {
  assert.equal(knownSendError({ code: "send_unconfirmed" }, "t3"), "Send unconfirmed. Check T3.");
  assert.equal(knownSendError({ error: "Delivery unknown. Don't resend." }, "t3"), "Send unconfirmed. Check T3.");
  assert.equal(knownSendError({ code: "send_unconfirmed" }, "notion"), "Send unconfirmed. Check Notion.");
});

test("review send carries the exact version, revision and idempotency key", async () => {
  const oldFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, input) => {
      assert.equal(new Headers(input?.headers).get("Idempotency-Key"), "exact-review-key");
      assert.deepEqual(JSON.parse(String(input?.body)), { sourceVersion: "on-screen", revision: "last-save" });
      return Response.json({ ok: true, delivered: "sample" });
    };
    const api = new HttpPinpointApi("http://127.0.0.1:9000", { deviceHeader: false });
    const send = api.send as (id: string, input: {sourceVersion: string; revision: string}, key: string) => Promise<unknown>;
    await send.call(api, "sample-review", { sourceVersion: "on-screen", revision: "last-save" }, "exact-review-key");
  } finally { globalThis.fetch = oldFetch; }
});

import { reserveWrite, settleWrite, writeRecords, type WriteRecord } from "../src/write-journal";
import { unconfirmedNotice, writeFailure } from "../src/send-errors";
import { verifyReviewSave, type ReviewCheckError } from "../src/review-confirmation";
import type { Deck, ReviewDraft } from "../../../shared/contract";

function memoryStore() {
  const values = new Map<string, string>();
  return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v) };
}
const source = "Keep the exact sentence on screen.";
const deck: Deck = { threadId: "fixture", sourceMessageId: "answer", sourceVersion: "visible",
  headline: "Real save shape", title: "Review", attention: "report", sourceText: source,
  points: [{ id: "point", quote: source, kind: "claim", glance: "Exact", index: 1 }],
  createdAt: "2026-01-01", splitter: "fixture" };
const draft: ReviewDraft = { threadId: deck.threadId, sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
  notes: [{ pointId: "point", text: "Please add a test.", verdict: "note" }], seen: [], updatedAt: deck.createdAt };

test("a reload immediately after reserving never sends the same review under a new key", () => {
  const storage = memoryStore();
  const first: WriteRecord = { kind: "review", requestKey: "first", threadId: deck.threadId,
    draft, input: { sourceVersion: "visible", revision: "original-revision" } };
  assert.equal(reserveWrite("one-workspace", first, storage), "reserved");
  const fromReload = writeRecords("one-workspace", storage)[0];
  assert.deepEqual(fromReload, first);
  const otherScreen = { ...first, requestKey: "new-key", input: { ...first.input, revision: "new-signature" } };
  assert.equal(reserveWrite("one-workspace", otherScreen, storage), "duplicate");
  settleWrite("one-workspace", first, unconfirmedNotice("t3"), storage);
  assert.equal(reserveWrite("one-workspace", otherScreen, storage), "duplicate");
  assert.equal(writeRecords("one-workspace", storage)[0]?.notice, unconfirmedNotice("t3"));
  assert.equal(reserveWrite("one-workspace", { ...first, draft: { ...draft, sourceVersion: "new-copy" } }, storage), "reserved");
});

test("Steer to Reply, repeated task words and approvals cannot mint new writes after uncertainty", () => {
  const storage = memoryStore();
  const steer: WriteRecord = { kind: "message", threadId: "one", requestKey: "before",
    input: { intent: "steer", expectedRunId: "run", text: "One request." }, text: "One request." };
  assert.equal(reserveWrite("scope", steer, storage), "reserved");
  assert.equal(reserveWrite("scope", { ...steer, requestKey: "different", input: { intent: "reply", text: steer.text } }, storage), "duplicate");
  const approval: WriteRecord = { ...steer, input: { intent: "approve", expectedSourceVersion: "v1" }, text: undefined, requestKey: "approval" };
  assert.equal(reserveWrite("scope", approval, storage), "reserved");
  assert.equal(reserveWrite("scope", { ...approval, requestKey: "approval-after-reload" }, storage), "duplicate");
  const task: WriteRecord = { kind: "task", requestKey: "a", text: "A task." };
  assert.equal(reserveWrite("scope", task, storage), "reserved");
  assert.equal(reserveWrite("scope", { ...task, requestKey: "b", text: " A  task. " }, storage), "duplicate");
  assert.equal(reserveWrite("unavailable", task, { ...storage, setItem() { throw new Error("full"); } }), "unavailable");
  // A definitive run_finished frees the words for the user's deliberate reply.
  settleWrite("scope", steer, undefined, storage);
  assert.equal(reserveWrite("scope", { ...steer, requestKey: "new", input: { intent: "reply" } }, storage), "reserved");
});

test("unknown or missing provider proof locks every write target; explicit updates are safe failures", () => {
  for (const app of ["t3", "notion", "gmail", undefined]) {
    for (const problem of [{}, { code: "failed" }, { code: "send_unconfirmed" }, { error: "Delivery unknown. Don't resend." }]) {
      assert.deepEqual(writeFailure(problem, app), { uncertain: true, notice: unconfirmedNotice(app) });
    }
    for (const [code, notice] of [["client_update_required", "Update Pinpoint on your glasses"], ["desk_update_required", "Update Pinpoint on your computer"]]) {
      assert.deepEqual(writeFailure({ code }, app), { uncertain: false, notice });
    }
  }
});

test("live desk metadata may differ, but source, note text, quote, verdict and option must match", () => {
  const bound = { ...draft, deckBinding: "desk-only", seen: ["point"], updatedAt: "2026-01-02",
    notes: draft.notes.map(note => ({ ...note, quote: source, audioMs: 1000 })) };
  assert.doesNotThrow(() => verifyReviewSave(deck, draft, bound));
  for (const changed of [{ quote: "Other sentence." }, { text: "Changed words." }, { verdict: "object" as const }, { option: "Different" }]) {
    assert.throws(() => verifyReviewSave(deck, draft, { ...bound, notes: [{ ...bound.notes[0]!, ...changed }] }),
      (error: unknown) => (error as ReviewCheckError).code === "notes_mismatch");
  }
  assert.throws(() => verifyReviewSave(deck, draft, { ...bound, sourceVersion: "new" }),
    (error: unknown) => (error as ReviewCheckError).code === "version_changed");
});

test("malformed and HTTP-5xx write responses never look like accepted writes", async () => {
  const oldFetch = globalThis.fetch;
  try {
    const api = new HttpPinpointApi("http://127.0.0.1:9000", { deviceHeader: false });
    globalThis.fetch = async () => new Response("unreadable", { status: 200 });
    for (const intent of ["reply", "steer", "approve"] as const) {
      const result = await api.message("fixture", { intent }, "stable-key");
      assert.equal(result.ok, false);
      assert.equal(result.code, "send_unconfirmed");
      assert.equal(writeFailure(result, "t3").notice, unconfirmedNotice("t3"));
    }
    await assert.rejects(api.send("fixture", { sourceVersion: "visible" }, "stable-key"));
    globalThis.fetch = async () => Response.json({ ok: true, delivered: "t3" }, { status: 502 });
    await assert.rejects(api.send("fixture", { sourceVersion: "visible" }, "stable-key"));
  } finally { globalThis.fetch = oldFetch; }
});

test("a stuck save has a distinct timeout diagnostic, without becoming a send", async () => {
  const { waitForReviewSave } = await import("../src/review-confirmation");
  await assert.rejects(waitForReviewSave(new Promise(() => {}), 8),
    (error: unknown) => (error as ReviewCheckError).code === "save_timed_out");
});

test("a live empty review is not confirmed without a revision", async () => {
  const { confirmationFor } = await import("../src/review-confirmation");
  assert.equal(confirmationFor(deck, { ...draft, notes: [] }, undefined, true), null);
});

test("a saved reply cannot change the order of outbound notes", () => {
  const first = { ...draft.notes[0]!, quote: source };
  const second = { pointId: "s:0-5", text: "Keep this first.", verdict: "note" as const, quote: "Keep " };
  assert.throws(() => verifyReviewSave(deck, { ...draft, notes: [first, second] }, { ...draft, notes: [second, first] }),
    (error: unknown) => (error as ReviewCheckError).code === "notes_mismatch");
});

test("a genuinely new change on the same version is not a repeat of an unconfirmed send", () => {
  const storage = memoryStore();
  const first: WriteRecord = { kind: "review", requestKey: "first", threadId: deck.threadId,
    draft, input: { sourceVersion: "visible", revision: "first-revision" } };
  assert.equal(reserveWrite("desk", first, storage), "reserved");
  assert.equal(reserveWrite("desk", { ...first, requestKey: "new-change",
    draft: { ...draft, notes: [{ ...draft.notes[0]!, text: "Please expand the example." }] } }, storage), "reserved");
});

test("an interrupted write cannot reach fetch even while the HTTP client is awaiting credentials", async () => {
  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  try {
    globalThis.fetch = async url => { seen.push(String(url)); return Response.json({ ok: true, delivered: "sample" }); };
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const api = new HttpPinpointApi("http://127.0.0.1:9000", {
      deviceHeader: false, token: async () => { await blocked; return null; },
    });
    let epoch = 0;
    const confirmedEpoch = epoch;
    let visible = true;
    const result = api.send("fixture", { sourceVersion: "visible", revision: "empty" }, "fixture-key",
      () => visible && confirmedEpoch === epoch);
    visible = false; epoch++; visible = true; release();
    await assert.rejects(result, /cancelled before dispatch/);
    assert.deepEqual(seen, []);
  } finally { globalThis.fetch = originalFetch; }
});
