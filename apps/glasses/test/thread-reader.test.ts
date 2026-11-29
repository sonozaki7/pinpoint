import { isSourceChanged, SEND_TEXT, staleReviewNotice, unconfirmedNotice } from "../src/send-errors";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { validateEvenHubPageContainer } from "@evenrealities/even_hub_sdk";
import type { Deck, InboxItem } from "../../../shared/contract";
import { HttpPinpointApi } from "../src/api";
import { pageFor } from "../src/display";
import { createLayout, layoutFor } from "../src/even";
import { LivePoll } from "../src/live-poll";
import { applySentenceVoice, countdownDue, reviewChanged, doubleTap, draftFor, initialState, moveFocus, openDeck, press, startReview } from "../src/model";
import { MockPinpointApi } from "../src/mock";
import { openSection, OUTLINE_LEAD_MS, READER_LEAD_IN_MS, resumeReading, sentencesForReading, showDecisions, startReading, suspendReading, tickReading, unseenPages } from "../src/reading-flow";
import { paginateMarkdown, readerLinks } from "../src/reader-markdown";
import { readerDwellMs, readerPage } from "../src/reader";
import { SAMPLE_AGENT_OUTPUT, SAMPLE_THREAD_ID, SAMPLE_WORKING_ID } from "../src/thread-sample";
import { acceptLive, allowMessageSend, applyMessageFailure, attachReply, decisionPress, decisionsFor, deliveryWords, messageHeard, messageNetworkFailure, newReplyId, openLive } from "../src/thread-flow";
import { LINE_HEIGHT, textWidth } from "../src/textfit";

const sample: InboxItem = { threadId: SAMPLE_THREAD_ID, title: "Import work", app: "t3", project: "Lab",
  attention: "plan", summary: "Plan", pointCount: 1, draftNotes: 0, deckReady: true, updatedAt: new Date(0).toISOString() };
const flagQuote = "Keep the old checkpoint until the retry succeeds.";
const deck: Deck = {
  threadId: sample.threadId, sourceMessageId: "v1", sourceVersion: "hash-v1", title: sample.title, headline: "Retry plan", attention: "plan",
  points: [{ id: "p1", index: 1, glance: "Keep old checkpoint", kind: "risk", flag: "Avoid data loss", quote: flagQuote }],
  sourceText: SAMPLE_AGENT_OUTPUT, createdAt: sample.updatedAt, splitter: "test",
};
const base = () => initialState({ demo: false, loading: false });
const review = (output = deck, item = sample) => openDeck(startReview(base(), item), output, false);
const read = () => startReading(review(), true, 100);

test("realistic agent markdown uses exact UTF-16 source ranges for each projected line", () => {
  const source = SAMPLE_AGENT_OUTPUT + "\n\n## Follow-up\r\nOne step preserves a 🧪 test name.  \r\n";
  const document = paginateMarkdown(source);
  const lines = document.pages.flatMap(p => p.lines);
  const text = lines.map(l => l.text).join("\n");
  assert.equal(document.pages.map(p => p.sourceText).join(""), source);
  assert.match(text, /IMPORT RETRY PLAN/);
  assert.match(text, /· Record the batch ID/);
  assert.match(text, /  · Keep the checkpoint/);
  assert.match(text, /…\/store\.ts/);
  assert.match(text, /Check: Same input twice/);
  assert.match(text, /Expected result: One batch, no duplicates/);
  assert.match(text, /Code · 10 lines · ts/);
  assert.match(text, /\\u\{1f9ea\}/);
  assert.doesNotMatch(text, /\*\*|\`|https:\/\/example/);
  assert.ok(lines.some(l => l.sourceText.includes("**batch ID**")));
  assert.ok(lines.some(l => l.sourceText.includes("checkpoints/store.ts")));
  assert.ok(lines.some(l => l.text === "Check: Same input twice" && l.sourceText === "Same input twice"));
  for (const line of lines) {
    assert.equal(line.sourceText, source.slice(line.start, line.end));
    assert.ok(line.start >= line.anchor!.start && line.end <= line.anchor!.end);
    assert.ok(textWidth(line.text) <= 534);
  }
  const full = paginateMarkdown(source, {}, true);
  assert.equal(full.pages.map(p => p.sourceText).join(""), source);
  assert.match(full.pages.map(p => p.displayText).join("\n"), /async function runBatch/);
  assert.ok(full.pages.some(p => p.lines.some(l => l.text.startsWith("  const previous"))));
});

test("move a whole sentence to the next page rather than split it if it fits", () => {
  const source = "A short line. Next line. This sentence has enough words to wrap across several very narrow display lines.";
  const doc = paginateMarkdown(source, { maxPx: 245, maxLines: 4 });
  const last = doc.pages.at(-1)!;
  assert.ok(!doc.pages[0]!.displayText.includes("This sentence"));
  assert.match(last.displayText, /This sentence/);
  assert.match(last.displayText, /display\s+lines\./);
});

test("reader UX budget: zero extra gestures through the whole answer, then one tap to approve", () => {
  let state = read();
  assert.ok(state.reading!.reader.playing);
  while (state.reading!.reader.playing) state = tickReading(state, state.reading!.reader.nextAt!);
  assert.equal(state.screen, "decision");
  assert.equal(state.notes.length, 0);
  assert.equal(state.seen.length, 0);
  assert.equal(state.message, null);
  assert.equal(countdownDue(state, 9e9), false, "nothing gets sent merely by reading");
  const selected = press(state, 9e9);
  assert.equal(selected.effect, undefined);
  assert.equal(selected.state.screen, "countdown");
  assert.deepEqual(selected.state.message!.input, { intent: "approve", expectedMessageId: "v1", expectedSourceVersion: "hash-v1" });
  assert.equal(allowMessageSend(selected.state, 9e9 + 4_999), false);
  assert.equal(allowMessageSend(selected.state, 9e9 + 5_000), true);
  assert.equal(allowMessageSend(press(selected.state, 9e9 + 4_000).state, 9e9 + 5_000), false);
});

test("sentence UX budget: two taps and one voice pin an unflagged UTF-16 quote, across pages", () => {
  let state = read();
  state = press(state, 120).state; // one tap: begin picker
  assert.equal(state.screen, "sentence");
  assert.equal(state.reading!.reader.playing, false);
  const startPage = state.reading!.reader.pageIndex;
  for (let i = 0; i < 15 && state.reading!.reader.pageIndex === startPage; i++) state = moveFocus(state, 1);
  assert.ok(state.reading!.reader.pageIndex > startPage);
  const selection = state.reading!.selected!;
  assert.notEqual(selection.pointId, "p1");
  const record = press(state, 250);
  assert.equal(record.effect?.type, "record-start");
  state = applySentenceVoice({ ...record.state, recordingStartedAt: null, transcribing: true }, "Make it retry-safe.", 400);
  assert.deepEqual(state.notes[0], { pointId: `s:${selection.start}-${selection.end}`, quote: deck.sourceText!.slice(selection.start, selection.end), verdict: "object", text: "Make it retry-safe." });
  assert.match(pageFor(state, 400).pane!, /You said: Make it retry-safe/);
  const page = state.reading!.reader.pageIndex;
  const continued = doubleTap(state, 500).state;
  assert.equal(continued.reading!.reader.pageIndex, page);
  assert.equal(continued.screen, "reader");
  assert.equal(continued.message, null);
});

test("matching flagged sentence starts highlighted and uses its existing point id", () => {
  const state = read();
  const index = state.reading!.reader.document.pages.findIndex(page => page.displayText.includes("Keep the old checkpoint"));
  const page = moveFocus(state, index);
  const picked = press(page, 0).state;
  assert.equal(picked.reading?.selected?.pointId, "p1");
  assert.deepEqual(pageFor(picked, 1).body?.filter(line => line.selected).map(line => line.text.trim()), ["> · Keep the old checkpoint until the retry succeeds."]);
  const result = applySentenceVoice({ ...picked, transcribing: true }, "Retain two copies of it.", 10);
  assert.equal(result.notes[0]?.pointId, "p1");
  assert.equal(result.notes[0]?.quote, undefined);
});

test("same reader and unflagged picker on Gmail and Notion", () => {
  for (const app of ["gmail", "notion"] as const) {
    const state = startReading(review(deck, { ...sample, app }), true, 0);
    const picked = press(state, 1).state;
    const recorded = applySentenceVoice({ ...picked, transcribing: true }, "Use the contact name from the request.", 2);
    assert.equal(recorded.notes.length, 1);
    assert.ok(recorded.notes[0]!.quote);
    assert.equal(recorded.pendingEdit?.anchor?.quote, app === "gmail" ? recorded.notes[0]!.quote : undefined);
    assert.ok(!decisionsFor(recorded).some(row => row.id === "approve"));
  }
});

test("point and free notes never migrate to a newer version; genuine duplicates get different source positions", () => {
  const repeated = "Two copies. Two copies.";
  const output = { ...deck, points: [], sourceText: repeated };
  let state = press(startReading(review(output)), 0).state;
  const anchors = sentencesForReading(state);
  assert.deepEqual(anchors.map(s => s.pointId), ["s:0-11", "s:12-23"]);
  state = applySentenceVoice({ ...moveFocus(state, 1), transcribing: true }, "Keep the second one.", 0);
  assert.equal(state.notes[0]?.pointId, "s:12-23");
  assert.equal(openDeck(state, output).notes[0]?.pointId, "s:12-23");
  const changed = openDeck(state, { ...output, sourceVersion: "hash-v2" });
  assert.equal(changed.notes.length, 0);
  assert.equal(changed.drafts[deck.threadId], undefined);
  assert.equal(changed.olderDrafts[deck.threadId]?.[0]?.notes[0]?.text, "Keep the second one.");
  assert.equal(draftFor(changed, 10)?.sourceVersion, "hash-v2");
  assert.equal(draftFor(changed, 10)?.notes.length, 0);
  assert.ok(!decisionsFor(startReading(changed)).some(row => row.id === "approve"));
});

test("the same version can be approved on an idle T3 answer; wording only picks the default", () => {
  const labels = (state: ReturnType<typeof read>) => decisionsFor(state).map(row => row.label).slice(0, 3);
  assert.deepEqual(labels(read()), ["Approve: go ahead", "Reply", "Read again"]);
  const report = (sourceText: string) => startReading(review({ ...deck, attention: "report", sourceText }));
  const ordinary = report("I'd add a check for the old login path before touching session state.");
  assert.deepEqual(labels(ordinary), ["Approve: go ahead", "Reply", "Read again"]);
  const finished = report("The login fix shipped yesterday. All checks passed.");
  assert.deepEqual(labels(finished), ["Reply", "Approve: go ahead", "Read again"]);
  const unclear = report("It might make sense to revisit this at some point.");
  assert.deepEqual(labels(unclear), ["Reply", "Approve: go ahead", "Read again"]);
  const choose = press(moveFocus({ ...finished, screen: "decision" }, 1), 1_000).state;
  assert.deepEqual(choose.message!.input, { intent: "approve", expectedMessageId: deck.sourceMessageId, expectedSourceVersion: deck.sourceVersion });
  assert.equal(allowMessageSend(choose, 5_999), false);
  assert.equal(allowMessageSend(choose, 6_000), true);
});

test("approval is never listed for another source, a question, a failure, a running item or unsent notes", () => {
  const state = read();
  const allowed = (reader: ReturnType<typeof read>) => decisionsFor(reader).some(row => row.id === "approve");
  const withNotes = { ...state, notes: [{ pointId: "p1", verdict: "object" as const, text: "Don't change it." }] };
  assert.equal(decisionsFor(withNotes)[0]?.label, "Send 1 change");
  assert.ok(!allowed(withNotes));
  for (const attention of ["failed", "question"] as const) {
    assert.ok(!allowed(startReading(review({ ...deck, attention }))));
  }
  for (const app of ["gmail", "notion"] as const) {
    assert.ok(!allowed(startReading(review(deck, { ...sample, app }))));
  }
  assert.ok(!allowed({ ...state, inbox: [{ ...sample, kind: "working", runId: "active" }] }));
  assert.ok(!allowed({ ...state, reviewKind: "catch-up" }));
  assert.ok(!allowed({ ...state, draftCheckFailed: true }));
  assert.ok(!allowed({ ...state, deck: { ...state.deck!, sourceMessageId: "unread" } }));
  assert.ok(!allowed({ ...state, deck: { ...state.deck!, sourceMessageId: "" } }));
  const oldDesk = startReading(review({ ...deck, sourceVersion: undefined }));
  assert.ok(!allowed(oldDesk));
  assert.match(pageFor({ ...oldDesk, screen: "decision" }, 0).pane!, /Update Pinpoint on your computer/);
  assert.ok(!allowed({ ...state, deck: { ...state.deck!, sourceVersion: "changed-with-same-id" } }));
});

test("steer UX budget: one tap, one voice, one targeted countdown; late steer keeps exact words", () => {
  const state = openLive(base(), { ...sample, kind: "working", runId: "run-1" });
  const recording = press(state, 3);
  assert.equal(recording.effect?.type, "record-start");
  const text = "Keep my wording exactly.";
  const command = messageHeard({ ...recording.state, recordingStartedAt: null, transcribing: true }, text, 100);
  assert.equal(command.screen, "countdown");
  assert.deepEqual(command.message!.input, { intent: "steer", expectedRunId: "run-1", text });
  assert.match(pageFor(command, 100).pane!, /Keep my wording exactly\./);
  const finish = applyMessageFailure(command, { ok: false, threadId: sample.threadId, code: "run_finished" }, 5_100);
  assert.equal(finish.screen, "message");
  assert.equal(finish.message!.input.text, text);
  assert.ok(!allowMessageSend(finish, Number.MAX_SAFE_INTEGER), "never convert the rejected steer automatically");
  assert.match(pageFor(finish, 5_100).footer, /Tap: Send as reply/);
  const reply = press(finish, 5_200).state;
  assert.deepEqual(reply.message!.input, { intent: "reply", text });
  assert.notEqual(reply.message!.requestKey, command.message!.requestKey);
  assert.equal(allowMessageSend(reply, 5_201), false);
});

test("Live only shows a genuinely fresh deck, targets new run ids and states provider delivery accurately", () => {
  const state = openLive(read(), { ...sample, kind: "working", runId: "run-1" });
  const snapshot = { ...state.live!.snapshot, state: "idle" as const, latestMessageId: "v2" };
  const changed = acceptLive(state, snapshot);
  assert.equal(newReplyId(changed.live!), "v2");
  assert.equal(attachReply(changed, deck), changed);
  const updated = attachReply(changed, { ...deck, sourceMessageId: "v2" });
  assert.match(pageFor(updated, 12_000).pane!, /^New reply · [1-9]/);
  assert.equal(press(updated, 12_000).effect?.type, "read-reply");
  assert.equal(newReplyId(acceptLive(state, { ...snapshot, latestMessageId: "v1" }).live!), undefined);
  assert.equal(deliveryWords({ ok: true, threadId: sample.threadId, mode: "queued" }), "Queued next");
  assert.equal(deliveryWords({ ok: true, threadId: sample.threadId, mode: "started" }), "Started");
  assert.equal(deliveryWords({ ok: true, threadId: sample.threadId, mode: "steered", delivered: "sample" }), "Sample: Steered");
});

test("Live poll starts immediately, repeats, aborts on hide, and ignores repeated renders", async () => {
  const signals: AbortSignal[] = [];
  const calls: string[] = [];
  const pull = new LivePoll(async (id, signal) => { calls.push(id); signals.push(signal); }, 10);
  try {
    pull.setKey("a");
    pull.setKey("a");
    assert.deepEqual(calls, ["a"]);
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.ok(calls.length >= 2);
    pull.setKey(null);
    const count = calls.length;
    assert.ok(signals.every(signal => signal.aborted));
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(calls.length, count);
    pull.setKey("b");
    assert.equal(calls.at(-1), "b");
  } finally { pull.setKey(null); }
});

test("mock verifies changed approval, route messaging and sample-only steer; HTTP carries 409 data", async () => {
  const mock = new MockPinpointApi({ threadFlow: true, sample: true });
  const { items } = await mock.inbox();
  assert.equal(items.find(item => item.threadId === SAMPLE_WORKING_ID)?.kind, "working");
  const status = await mock.live(SAMPLE_WORKING_ID);
  assert.equal((await mock.message(SAMPLE_WORKING_ID, { intent: "steer", text: "Check imports", expectedRunId: status.runId })).delivered, "sample");
  assert.equal((await mock.message(SAMPLE_THREAD_ID, { intent: "approve", expectedMessageId: "wrong" })).code, "changed");

  const prior = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "http://127.0.0.1:1/api/thread/a%2Fb/message");
    assert.equal(new Headers(init!.headers).get("Idempotency-Key"), "one-send");
    return Response.json({ ok: false, threadId: "a/b", code: "changed" }, { status: 409 });
  };
  try {
    const api = new HttpPinpointApi("http://127.0.0.1:1", { deviceHeader: false });
    const result = await api.message("a/b", { intent: "approve", expectedMessageId: "v1", expectedSourceVersion: "hash-v1" }, "one-send");
    assert.equal(result.code, "changed");
  } finally { globalThis.fetch = prior; }
});

test("native word and pictogram layouts stay within SDK limits and preserve reader code indentation", () => {
  const reader = read();
  const codeIndex = reader.reading!.reader.document.pages.findIndex(page => page.detail === "code");
  const summary = moveFocus(reader, codeIndex);
  assert.match(readerPage(summary.reading!.reader)!.displayText, /Code · 10 lines/);
  const raw = press(summary, 0).state;
  assert.equal(raw.screen, "source");
  assert.match(readerPage(raw.reading!.reader)!.displayText, /async function runBatch/);
  for (const state of [reader, press(reader, 0).state, summary, raw, openLive(base(), { ...sample, runId: "running" })]) {
    const page = pageFor(state, 0);
    for (const mode of ["text", "icons"] as const) {
      assert.doesNotThrow(() => validateEvenHubPageContainer(createLayout(page, mode)));
      const layout = layoutFor(page, mode);
      assert.ok(layout.text.length <= 8);
      assert.ok((layout.images?.length ?? 0) <= 4);
      for (const box of layout.text.filter(box => !box.capture)) {
        assert.ok(box.content.split("\n").every(line => textWidth(line) <= box.width), box.content);
        assert.ok(box.content.split("\n").length * LINE_HEIGHT <= box.height, box.content);
      }
      if (mode === "icons") {
        for (const gesture of page.visual!.gestures) {
          assert.ok(layout.images!.some(box => box.cells.some(cell => cell.kind === "icon" && cell.icon === gesture.gesture)));
        }
      }
    }
  }
});

test("sanitised rehearsal plan: real layout, exact labels and timing, and the requested sentence in 3 gestures", () => {
  const sourceText = readFileSync(new URL("./rehearsal-plan.md", import.meta.url), "utf8");
  const rehearsal = startReading(review({ ...deck, sourceText, points: [] }), true, 0);
  const doc = rehearsal.reading!.reader.document;
  const visible = doc.pages.map(page => page.displayText).join(" ");
  assert.equal(doc.pages.length, 14);
  assert.match(visible, /https:\/\/pinpoint-api\.qolso\.com on its network/);
  assert.match(visible, /The current manifest also allows/);
  assert.match(visible, /The package command type-checks/);
  assert.match(visible, /Automated checks: Run/);
  assert.match(visible, /inside the new \.ehpk for version/);
  assert.match(visible, /documented 8788 flow/);
  assert.match(visible, /then passes app\.json directly to evenhub pack/);
  assert.doesNotMatch(visible, /example\.com|``|\*\*|\]\(/);
  const time = [120, 150, 180].map(wpm => OUTLINE_LEAD_MS + READER_LEAD_IN_MS + doc.pages.reduce((ms, page) => ms + readerDwellMs(page, wpm), 0));
  assert.deepEqual(time, [274_200, 223_700, 190_037]);

  const quote = "Add a focused check that fails if the release manifest lists anything other than the cloud origin.";
  const target = sentencesForReading(rehearsal).find(sentence => sentence.quote === quote)!;
  assert.equal(target.quote, sourceText.slice(target.start, target.end));
  assert.equal(target.start, sourceText.indexOf(quote));
  assert.equal(doc.pages[8]!.lines.filter(line => line.anchor?.start === target.start).length, 2);
  const page9 = moveFocus(rehearsal, 8);
  const picker = press(page9, 0).state;
  assert.match(picker.reading!.selected!.quote, /package command/);
  const picked = moveFocus(moveFocus(picker, 1), 1);
  assert.equal(picked.reading!.selected!.quote, quote, "one tap plus two swipes to select");
  assert.equal(press(picked, 1).effect?.type, "record-start", "then one tap to speak");
});

test("Markdown link targets stay available by intent, but even Full text hides a local destination", () => {
  const file = "/tmp/example-workspace/manifest.json";
  const source = `Look at the [current manifest](${file}). Then check \`app.json\`.`;
  const links = readerLinks(source);
  assert.equal(links[0]?.target, file);
  assert.equal(source.slice(links[0]!.start, links[0]!.end), `[current manifest](${file})`);
  for (const raw of [false, true]) {
    const doc = paginateMarkdown(source, {}, raw);
    assert.equal(doc.pages.map(page => page.sourceText).join(""), source);
    const rendered = doc.pages.map(page => page.displayText).join(" ");
    assert.match(rendered, /current manifest/);
    assert.doesNotMatch(rendered, /example-workspace|manifest\.json/);
  }
});

test("steer receipt tells the truth for all delivery results, with no implicit resends", () => {
  const names = (mode?: "steered" | "started" | "queued") => deliveryWords({ ok: true, threadId: sample.threadId, mode }, "steer");
  assert.equal(names("steered"), "Steered");
  assert.equal(names("started"), "Run had ended. Sent as a new message");
  assert.equal(names("queued"), "Queued next");
  assert.equal(names(), "Sent. Check the thread.");
  for (const mode of ["steered", "started", "queued", undefined] as const) {
    const result = { ok: true, threadId: sample.threadId, mode };
    const live = openLive(base(), sample, deliveryWords(result, "steer"));
    assert.equal(live.message, null);
    assert.equal(allowMessageSend(live, 9e9), false);
    assert.match(pageFor(live, 0).pane!, new RegExp(names(mode).replace(".", "\\.")));
  }
  const live = openLive(base(), { ...sample, kind: "working", runId: "old" });
  const mic = press(live, 1).state;
  const sent = messageHeard({ ...mic, recordingStartedAt: null, transcribing: true }, "Stay on the import task.", 2);
  const unsupported = applyMessageFailure(sent, { ok: false, threadId: sample.threadId, code: "unsupported" }, 3);
  assert.match(pageFor(unsupported, 3).subtitle!, /Can't steer here\. Nothing sent\./);
  assert.equal(unsupported.message!.input.text, "Stay on the import task.");
  assert.equal(press(unsupported, 4).state, unsupported);
  assert.ok(!pageFor(unsupported, 3).footer.includes("Send"));
});

test("a lost reply never offers a retry and retains the unchanged words", () => {
  const live = openLive(base(), { ...sample, kind: "working", runId: "target-run" });
  const recording = press(live, 0).state;
  const confirmed = messageHeard({ ...recording, recordingStartedAt: null, transcribing: true }, "Use the new checkpoint.", 2);
  const failed = messageNetworkFailure({ ...confirmed, message: { ...confirmed.message!, attempts: 1 } });
  assert.equal(failed.screen, "message");
  assert.equal(pageFor(failed, 3).subtitle, unconfirmedNotice("t3"));
  assert.equal(failed.message!.requestKey, confirmed.message!.requestKey);
  assert.deepEqual(failed.message!.input, confirmed.message!.input);
  assert.equal(allowMessageSend(failed, 9e9), false);
  assert.equal(press(failed, 4).state, failed);
});

test("voice returned after a pause waits for a deliberate tap, without starting a timer", () => {
  const live = openLive(base(), { ...sample, kind: "working", runId: "target-run" });
  const recording = press(live, 0).state;
  const result = messageHeard({ ...recording, recordingStartedAt: null, transcribing: true }, "Keep these words.", 2, false);
  assert.equal(result.screen, "message");
  assert.equal(result.message?.input.text, "Keep these words.");
  assert.equal(allowMessageSend(result, 100_000), false);
  assert.equal(press(result, 100_001).state.countdownStartedAt, 100_001);
});

test("Gmail cannot send an unchanged draft as if the requested edit had been applied", () => {
  const state = startReading(review({ ...deck, recipient: "you" }, { ...sample, app: "gmail" }));
  const pending = { ...state, notes: [{ pointId: "p1", verdict: "object" as const, text: "Keep the line." }] };
  assert.ok(!decisionsFor(pending).some(option => option.id === "changes"));
  const edited = { ...pending, notes: [{ ...pending.notes[0]!, after: "Keep only this line." }] };
  assert.equal(decisionsFor(edited)[0]?.label, "Send edited email");
  assert.equal(decisionsFor(state)[0]?.label, "Send email");
});

test("outline starts without a gesture, or swipes plus one tap jump to a real section", () => {
  const sourceText = readFileSync(new URL("./rehearsal-plan.md", import.meta.url), "utf8");
  const reviewing = review({ ...deck, sourceText, points: [{ ...deck.points[0]!, quote: "Keep the network permission description and microphone permission unchanged." }] });
  const outline = startReading(reviewing, true, 0, true);
  assert.equal(outline.screen, "outline");
  assert.equal(outline.reading!.shown.length, 0);
  assert.deepEqual(outline.reading!.sections.map(s => [s.title, s.pages, s.flagged]), [
    ["Finding", 4, false], ["Options and tradeoffs", 3, false], ["Recommendation", 3, true], ["Verification", 4, false],
  ]);
  assert.equal(openSection(outline, 3_999, true), outline);
  let auto = openSection(outline, OUTLINE_LEAD_MS, true);
  assert.equal(auto.reading!.reader.pageIndex, 0);
  while (auto.reading!.reader.playing) auto = tickReading(auto, auto.reading!.reader.nextAt!);
  assert.equal(auto.screen, "decision");
  assert.equal(unseenPages(auto), 0);
  assert.equal(auto.message, null);
  assert.doesNotMatch(pageFor(auto, 5e5).pane!, /Not shown/);

  const selected = moveFocus(moveFocus(outline, 1), 1);
  assert.equal(openSection(selected, 9_000, true), selected, "first swipe cancels auto-start");
  let jumped = press(selected, 1_000).state;
  assert.equal(jumped.reading!.reader.pageIndex, 7);
  assert.equal(jumped.reading!.shown.length, 1);
  assert.equal(doubleTap(jumped, 1_100).state.screen, "outline");
  while (jumped.reading!.reader.playing) jumped = tickReading(jumped, jumped.reading!.reader.nextAt!);
  assert.equal(jumped.screen, "decision");
  assert.match(pageFor(jumped, 5e5).pane!, /Not shown: 7 pages/);
  assert.equal(decisionsFor(jumped)[0]?.id, "approve", "skips are disclosed, not silently treated as read");
});

test("long outline scrolls and small/unsectioned outputs go straight to reading", () => {
  const long = Array.from({ length: 12 }, (_, i) => `## Review section ${i + 1}\n\nThis is a real heading with one sentence.`).join("\n\n");
  const outline = startReading(review({ ...deck, sourceText: long }), true, 0, true);
  assert.equal(outline.reading!.sections.length, 12);
  const last = moveFocus(outline, 11);
  assert.match(pageFor(last, 0).pane!, /Review section 12/);
  assert.doesNotMatch(pageFor(last, 0).pane!, /Review section 1 +1 page/);
  assert.equal(press(last, 0).state.reading!.reader.pageIndex, 11);
  for (const sourceText of ["# Brief\nShort output.", "No heading in this long output. ".repeat(80)]) {
    assert.equal(startReading(review({ ...deck, sourceText }), true, 0, true).screen, "reader");
  }
});

test("hiding controls doesn't change the body; pause restores the same one-row footer", () => {
  const state = read();
  const visible = pageFor(state, 101);
  const quiet = pageFor(state, 3_400);
  assert.equal(visible.cues!.length, 4);
  assert.equal(quiet.cues!.length, 0);
  assert.deepEqual(visible.body, quiet.body);
  const geometry = (page: typeof visible) => layoutFor(page, "icons").text.filter(x => x.name.startsWith("body"));
  assert.deepEqual(geometry(visible), geometry(quiet));
  const paused = moveFocus(state, 1);
  assert.equal(pageFor(paused, 3_400).cues!.length, 4);
});

test("background dwell resumes with remaining time, not elapsed hidden time, and never skips a page", () => {
  const state = read();
  const due = state.reading!.reader.nextAt!;
  const paused = suspendReading(state, due - 1_400);
  assert.equal(paused.state.reading!.reader.playing, false);
  assert.equal(tickReading(paused.state, due + 90_000), paused.state);
  const resumed = resumeReading(paused.state, paused.resume, due + 91_000);
  assert.equal(resumed.reading!.reader.nextAt, due + 92_400);
  assert.equal(resumed.reading!.reader.pageIndex, 0);
  const late = tickReading(resumed, due + 900_000);
  assert.equal(late.reading!.reader.pageIndex, 1);
  assert.ok(late.reading!.reader.nextAt! > due + 900_000);
  assert.equal(resumeReading(moveFocus(paused.state, 1), paused.resume, due + 99_000).reading!.reader.playing, false);
});

test("short failures display the next action and preserve the full transcript without offering resend", () => {
  const live = openLive(base(), { ...sample, kind: "working", runId: "active" });
  const voice = press(live, 1).state;
  const text = "Keep the fallback until the tests pass.";
  const countdown = messageHeard({ ...voice, recordingStartedAt: null, transcribing: true }, text, 2);
  for (const [code, error, expected] of [
    ["unsupported", SEND_TEXT.update, SEND_TEXT.update],
    ["failed", "Delivery unknown. Don't resend.", unconfirmedNotice("t3")],
    ["changed", "This version was already approved.", SEND_TEXT.used],
    ["not_allowed", "Wait for the running turn.", SEND_TEXT.busy],
  ] as const) {
    const state = applyMessageFailure(countdown, { ok: false, threadId: sample.threadId, code, error }, 10);
    const page = pageFor(state, 10);
    assert.equal(page.subtitle, expected);
    assert.ok(textWidth(expected) < 460);
    assert.equal(state.message?.input.text, text);
    assert.match(page.pane!, /Keep the fallback/);
    assert.ok(!page.cues!.some(c => c.gesture === "tap"));
    assert.equal(allowMessageSend(state, 9e9), false);
  }
});

test("all review apps preserve old notes and offer a fresh read when the output changes", () => {
  const transcript = "Keep the original setting.";
  for (const app of ["t3", "notion", "gmail"] as const) {
    const opened = startReading(review(deck, { ...sample, app }), false);
    const note = { pointId: "p1", verdict: "object" as const, text: transcript };
    const notice = staleReviewNotice({ code: "changed", error: "Output changed. Review it again." }, app)!;
    const changed = reviewChanged(showDecisions({ ...opened, notes: [note] }), notice, 10);
    assert.match(pageFor(changed, 10).pane ?? "", /Output changed\. Review it again\./);
    assert.deepEqual(decisionsFor(changed).map(action => action.label), ["Open new output"]);
    assert.equal(press(changed, 10).effect?.type, "retry-deck");
    const fresh = openDeck(startReview(changed, { ...sample, app }), { ...deck, sourceVersion: "updated" });
    assert.deepEqual(fresh.notes, []);
    assert.deepEqual(fresh.olderDrafts[deck.threadId]?.[0]?.notes, [note]);
  }
});

test("reply, steer and approval without a mode never claim a result or offer a resend", () => {
  const decision = showDecisions(read());
  const live = openLive(base(), { ...sample, kind: "working", runId: "run" });
  for (const pending of [decisionPress(decision, 1, "reply").state, press(live, 1).state, decisionPress(decision, 1, "approve").state]) {
    assert.ok(pending.message);
    const intent = pending.message.input.intent;
    const result = { ok: true, threadId: sample.threadId } as const;
    assert.equal(deliveryWords(result, intent), SEND_TEXT.acceptedNoMode);
    const shown = applyMessageFailure(pending, result, 2);
    assert.equal(pageFor(shown, 2).subtitle, SEND_TEXT.acceptedNoMode);
    assert.equal(press(shown, 3).state, shown);
  }
});

test("approval shows the exact safe plan-mode notice without reopening or retrying", () => {
  const approval = decisionPress(showDecisions(read()), 1, "approve").state;
  for (const error of ["Plan mode may be off. Check T3.", "Plan mode not restored. Check T3."]) {
    const outcome = { ok: false, threadId: sample.threadId, code: "changed" as const, error };
    assert.equal(isSourceChanged(outcome), false);
    const shown = applyMessageFailure(approval, outcome, 2);
    assert.equal(pageFor(shown, 2).subtitle, error);
    assert.equal(press(shown, 5_002).state, shown);
  }
});
