import { strict as assert } from "node:assert";
import { test } from "node:test";
import { applyEdit } from "../../../shared/edit";
import {
  WORKDAY_CONTEXT, WORKDAY_DISCLOSURE, WORKDAY_FIXTURES, WORKDAY_NOTES,
  WORKDAY_QUESTIONS, WORKDAY_RESULTS,
} from "../../../shared/workday-demo";

test("workday fixtures are complete, source-grounded sample outputs with stable anchors", () => {
  const ids = new Set<string>();
  for (const fixture of WORKDAY_FIXTURES) {
    assert.ok(!ids.has(fixture.thread.threadId));
    ids.add(fixture.thread.threadId);
    assert.equal(fixture.sample, true);
    assert.equal(fixture.disclosure, WORKDAY_DISCLOSURE);
    assert.equal(fixture.source.app, fixture.thread.app);
    assert.equal(fixture.deck.threadId, fixture.thread.threadId);
    assert.equal(fixture.deck.sourceMessageId, fixture.source.sourceMessageId);
    const wordCount = fixture.source.text.trim().split(/\s+/).length;
    assert.ok(wordCount >= 100 && wordCount <= 200, `${fixture.thread.threadId}: ${wordCount} words`);
    let previousEnd = 0;
    fixture.deck.points.forEach((point, index) => {
      assert.equal(point.id, `p${index + 1}`);
      assert.equal(point.index, index + 1);
      assert.ok(point.glance.length <= 44, `${point.id}: glance too long`);
      assert.match(point.glance, /^[\x20-\x7e]+$/);
      assert.ok(point.quote.length <= 200, `${fixture.thread.threadId}/${point.id}: quote too long (${point.quote.length})`);
      const at = fixture.source.text.indexOf(point.quote);
      assert.ok(at >= previousEnd, `${fixture.thread.threadId}/${point.id}: source-order anchor`);
      assert.equal(fixture.source.text.lastIndexOf(point.quote), at, "quote identifies only one exact source range");
      assert.equal(fixture.source.text.slice(at, at + point.quote.length), point.quote);
      previousEnd = at + point.quote.length;
      for (const option of point.options ?? []) {
        assert.ok(option.length <= 24);
        assert.match(option, /^[\x20-\x7e]+$/);
      }
    });
    // A page can always be related back to at least one point in every substantive paragraph.
    for (const paragraph of fixture.source.text.split("\n\n").filter((text) => text.length > 40)) {
      assert.ok(fixture.deck.points.some((point) => paragraph.includes(point.quote)), `${fixture.thread.threadId}: unanchored paragraph`);
    }
  }
  assert.deepEqual([...ids], ["handover-reply", "pilot-launch", "retry-policy"]);
});

test("Mika spots a realistic stale-context handover mismatch without a pre-flagged bad line", () => {
  const fixture = WORKDAY_FIXTURES.find((entry) => entry.thread.app === "gmail")!;
  assert.equal(fixture.service.name, "Gmail");
  assert.equal(fixture.service.family, "Google Workspace");
  assert.equal(fixture.service.icon, "gmail");
  assert.match(fixture.source.text, /client note, received after drafting/);
  assert.match(fixture.deck.points[0]!.quote, /12:00 on Friday, 4 December/);
  assert.match(fixture.deck.points[1]!.quote, /earlier engineering checklist.*17:00/s);
  assert.match(fixture.deck.points[2]!.quote, /Friday at 17:00/);
  for (const point of fixture.deck.points) {
    assert.equal(point.flag, undefined);
    assert.equal(point.why, undefined);
    assert.equal(point.risk, undefined);
  }
  const result = WORKDAY_RESULTS[fixture.thread.threadId]!;
  const note = WORKDAY_NOTES.find((entry) => entry.threadId === fixture.thread.threadId)!;
  assert.equal(note.pointId, "p3");
  assert.equal(result.before, fixture.deck.points[2]!.quote);
  assert.equal(note.text.replace(/^Say /, ""), result.after);
  const edit = applyEdit(result.before, note.text);
  assert.equal(edit.ok, true, "the existing voice-edit grammar accepts the demo correction");
  assert.equal(edit.after, result.after, "the actual grammar produces the demonstrated new sentence");
  assert.match(result.after!, /Friday at 12:00.*walkthrough on Monday/);
  const changedSource = fixture.source.text.replace(result.before, result.after!);
  assert.ok(changedSource.includes(fixture.deck.points[0]!.quote), "latest-client context survives the edit");
  for (const point of fixture.deck.points.filter((p) => p.id !== "p3")) assert.ok(changedSource.includes(point.quote), "unrelated source paragraph stays intact");
});

test("Notion feedback is a paragraph comment, not a fabricated page rewrite", () => {
  const fixture = WORKDAY_FIXTURES.find((entry) => entry.thread.app === "notion")!;
  assert.equal(fixture.service.icon, "notion");
  assert.match(fixture.source.text, /feedback on Monday, 7 December/);
  assert.match(fixture.deck.points[3]!.quote, /After Friday's handover, publish/);
  for (const point of fixture.deck.points) {
    assert.equal(point.flag, undefined);
    assert.match(point.anchor!, /^sample-notion-/);
  }
  const result = WORKDAY_RESULTS[fixture.thread.threadId]!;
  assert.equal(result.kind, "paragraph-comment");
  assert.equal(result.before, fixture.deck.points[3]!.quote);
  assert.equal(result.after, undefined);
  assert.match(result.response, /has not been rewritten/);
});

test("the agent asks a genuine rollout question with source-matched options", () => {
  const fixture = WORKDAY_FIXTURES.find((entry) => entry.thread.app === "t3")!;
  const point = fixture.deck.points.find((entry) => entry.kind === "question")!;
  const question = fixture.source.question!.questions[0]!;
  assert.equal(fixture.service.name, "T3 Code");
  assert.equal(point.id, "p5");
  assert.equal(point.questionId, question.id);
  assert.equal(point.quote, question.question);
  assert.deepEqual(point.options, question.options);
  assert.deepEqual(point.options, ["After client acceptance", "Pilot invites only", "Open public sign-up"]);
  assert.match(fixture.source.text, /connection drops/);
  assert.match(fixture.source.text, /This keeps the first version small/);
  assert.match(WORKDAY_RESULTS[fixture.thread.threadId]!.response, /nothing has been deployed/);
});

test("every result and question is clearly sample-only, with a consistent client and schedule", () => {
  assert.equal(WORKDAY_CONTEXT.client, "Priya");
  assert.equal(new Date(`${WORKDAY_CONTEXT.handoverDate}T12:00:00Z`).getUTCDay(), 5);
  assert.equal(new Date(`${WORKDAY_CONTEXT.followUpDate}T12:00:00Z`).getUTCDay(), 1);
  assert.equal(WORKDAY_CONTEXT.handoverTime, "12:00");
  for (const fixture of WORKDAY_FIXTURES) {
    assert.ok(WORKDAY_QUESTIONS[fixture.thread.threadId]);
    assert.match(fixture.source.text, /Priya/);
    const result = WORKDAY_RESULTS[fixture.thread.threadId]!;
    assert.equal(result.sample, true);
    assert.equal(result.disclosure, WORKDAY_DISCLOSURE);
    assert.match(result.response, /^Sample /);
    assert.ok(fixture.source.text.includes(result.before));
  }
});
