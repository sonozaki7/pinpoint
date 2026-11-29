import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ReviewDraft } from "../../../shared/contract";
import { WORKDAY_FIXTURES, WORKDAY_NOTES, WORKDAY_RESULTS } from "../../../shared/workday-demo";
import { MockPinpointApi } from "../src/mock";
import { adoptInbox, chooseOption, draftFor, initialState, openDeck, startReview } from "../src/model";

const createApi = () => new MockPinpointApi({ workday: true, extended: true, sample: true });

async function chooseRollout(api: MockPinpointApi, index: number): Promise<ReviewDraft> {
  const inbox = await api.inbox();
  const item = inbox.items.find(entry => entry.threadId === "retry-policy")!;
  assert.ok(item);
  const deck = await api.deck(item.threadId);
  const state = openDeck(startReview(adoptInbox(initialState({ demo: true, loading: false }), inbox.items, { demo: true, offline: false }), item), deck);
  assert.equal(state.screen, "options", "the actual question opens on selectable options");
  assert.equal(deck.points[state.focus]?.id, "p5");
  const chosen = chooseOption(state, index, 1_000);
  const draft = draftFor(chosen, 1_000)!;
  assert.ok(draft);
  assert.equal(draft.notes[0]?.option, deck.points[state.focus]!.options![index]);
  assert.equal(draft.notes[0]?.text, undefined, "the real option contract is not a spoken text note");
  await api.putReview(draft);
  return draft;
}

test("an actual UI rollout choice creates an exact, separately versioned sample follow-up", async () => {
  const api = createApi();
  const before = await api.deck("retry-policy");
  const draft = await chooseRollout(api, 0);
  const preview = await api.preview("retry-policy", draft);
  assert.match(preview.message, /After client acceptance/);
  const sent = await api.send("retry-policy");
  assert.equal(sent.ok, true);
  assert.equal(sent.delivered, "demo-log");
  assert.match(sent.receipt!.lines[0]!.text, /^Sample answer\. Nothing deployed\.$/);
  const inbox = await api.inbox();
  assert.equal(inbox.items.some(item => item.threadId === "retry-policy"), false);
  const follow = inbox.items.find(item => item.threadId === "retry-policy-followup");
  assert.ok(follow, "a real chooseOption()/draftFor() answer must reach the sample continuation");
  assert.equal(follow.app, "t3");
  const output = await api.deck(follow.threadId);
  const exact = WORKDAY_RESULTS["retry-policy"]!.after!;
  assert.equal(output.points[0]!.quote, exact);
  assert.equal(output.sourceText, `Sample agent response\n\n${exact}\n\nThis is a simulated continuation. Nothing has been deployed.`);
  assert.notEqual(output.sourceMessageId, before.sourceMessageId);
  assert.ok(output.sourceText!.includes(output.points[0]!.quote));
  assert.match(output.title, /^Sample:/);
});

test("each offered rollout option survives the actual choice contract without silently taking the recommendation", async () => {
  const options = WORKDAY_FIXTURES.find(entry => entry.thread.threadId === "retry-policy")!.deck.points.find(point => point.id === "p5")!.options!;
  for (let index = 1; index < options.length; index++) {
    const api = createApi();
    await chooseRollout(api, index);
    await api.send("retry-policy");
    const output = await api.deck("retry-policy-followup");
    const quote = `I will use the selected rollout option: ${options[index]}.`;
    assert.equal(output.points[0]!.quote, quote);
    assert.equal(output.sourceText, `Sample agent response\n\n${quote}\n\nThis is a simulated continuation. Nothing has been deployed.`);
  }
});

test("Gmail sample correction is applied locally but its receipt never claims an email was sent", async () => {
  const api = createApi();
  const original = await api.deck("handover-reply");
  const fixtureNote = WORKDAY_NOTES.find(note => note.threadId === original.threadId)!;
  const edit = await api.edit(original.threadId, fixtureNote.pointId, fixtureNote.text);
  assert.equal(edit.ok, true);
  assert.equal(edit.after, WORKDAY_RESULTS[original.threadId]!.after);
  const draft: ReviewDraft = { threadId: original.threadId, sourceMessageId: original.sourceMessageId, notes: [{ pointId: fixtureNote.pointId, verdict: "note", text: fixtureNote.text, after: edit.after }], seen: [], updatedAt: new Date(0).toISOString() };
  await api.putReview(draft);
  const sent = await api.send(original.threadId);
  assert.equal(sent.delivered, "demo-log");
  assert.deepEqual(sent.receipt?.lines, [{ app: "gmail", text: "Sample draft only. Nothing emailed.", ok: true }]);
  assert.equal(sent.telegramLink, undefined);
  assert.equal(sent.receipt?.followUpThreadId, undefined);
  assert.deepEqual(await api.deck(original.threadId), original, "the reader still receives the exact original snapshot; the local edit is separate");
});

test("Notion sample feedback stays a comment and never claims a real page write", async () => {
  const api = createApi();
  const original = await api.deck("pilot-launch");
  const note = WORKDAY_NOTES.find(entry => entry.threadId === original.threadId)!;
  const draft: ReviewDraft = { threadId: original.threadId, sourceMessageId: original.sourceMessageId, notes: [{ pointId: note.pointId, verdict: "note", text: note.text }], seen: [], updatedAt: new Date(0).toISOString() };
  await api.putReview(draft);
  const preview = await api.preview(original.threadId, draft);
  assert.ok(preview.message.includes(original.points.find(point => point.id === note.pointId)!.quote));
  assert.ok(preview.message.includes(note.text));
  const sent = await api.send(original.threadId);
  assert.equal(sent.delivered, "demo-log");
  assert.deepEqual(sent.receipt?.lines, [{ app: "notion", text: "Sample comment. No page rewritten.", ok: true }]);
  assert.equal(sent.telegramLink, undefined);
  assert.deepEqual(await api.deck(original.threadId), original);
});

test("workday sends need no network and cannot manufacture a continuation without a chosen answer", async () => {
  const oldFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("Unexpected network action in the sample workspace"); };
  try {
    const api = createApi();
    for (const id of ["handover-reply", "pilot-launch", "retry-policy"]) {
      const sent = await api.send(id);
      assert.equal(sent.ok, true);
      assert.equal(sent.delivered, "demo-log");
      assert.ok(sent.receipt!.lines.every(line => !line.link && line.text.startsWith("Sample ")));
    }
    assert.equal((await api.inbox()).items.some(item => item.threadId === "retry-policy-followup"), false);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = oldFetch;
  }
});
