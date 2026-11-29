// Run against the real cloud server in unpaired SAMPLE mode, with scripted voice.
// Launch src/index.ts directly (not npm start, which can load .env) with an
// empty environment, loopback host, temp data dir and PINPOINT_SCRIPTED_TRANSCRIPTS.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ApiFailure, HttpPinpointApi } from "../src/api";
import { pageFor } from "../src/display";
import { applySentenceVoice, countdownDue, draftFor, initialState, moveFocus, openDeck, press, startReview } from "../src/model";
import { showDecisions, startReading, tickReading } from "../src/reading-flow";
import { acceptLive, allowMessageSend, applyMessageFailure, attachReply, decisionPress, deliveryWords, messageHeard, newReplyId, openLive } from "../src/thread-flow";

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, "Pass the local sample server's port");
const device = randomUUID();
const api = new HttpPinpointApi(`http://127.0.0.1:${port}`, { sample: "developer", device: async () => device, token: async () => null });
assert.equal((await api.health()).workspace, "sample", "Do not run this on a paired workspace");

const { items } = await api.inbox();
const item = items.find(row => row.attention === "plan" && (!row.app || row.app === "t3"));
assert.ok(item);
const deck = await api.deck(item.threadId);
assert.ok(!("pending" in deck) && deck.sourceVersion && deck.sourceText);
const base = { ...initialState({ loading: false, demo: false }), workspace: "sample" as const, inbox: items, legacyReview: false };
let state = startReading(openDeck(startReview(base, item), deck, false), true, 0, true);
assert.equal(state.screen, "outline");
assert.ok(state.reading?.sections.length);
console.log(`Inbox/open/outline: ${items.length} rows; ${state.reading.sections.length} outline section(s); ${state.reading.reader.document.pages.length} pages`);

state = press(state, 1).state;
assert.equal(state.screen, "reader");
state = press(state, 2).state;
assert.equal(state.screen, "sentence");
for (let i = 0; !state.reading?.selected?.pointId.startsWith("s:") && i < 30; i++) state = moveFocus(state, 1);
const selected = state.reading?.selected;
assert.ok(selected && selected.pointId.startsWith("s:"), "Sample plan should have a free exact sentence to select");
assert.equal(deck.sourceText.slice(selected.start, selected.end), selected.quote);
const record = press(state, 3);
assert.equal(record.effect?.type, "record-start");
// The server uses the explicit sample transcript script, not a live mic or external service.
const pcm = new Uint8Array(320);
const noteVoice = await api.voice(pcm);
state = applySentenceVoice({ ...record.state, recordingStartedAt: null, transcribing: true }, noteVoice.text, 4);
const draft = draftFor(state, 5);
assert.ok(draft);
await assert.rejects(api.putReview({ ...draft, sourceVersion: "stale-copy" }),
  (error: unknown) => error instanceof ApiFailure && error.status === 409 && error.responseCode === "changed");
const saved = await api.putReview(draft);
assert.equal(saved.sourceVersion, deck.sourceVersion);
assert.equal(saved.sourceMessageId, deck.sourceMessageId);
assert.deepEqual(saved.notes.map(n => [n.pointId, n.quote, n.text]), [[selected.pointId, selected.quote, noteVoice.text]]);
assert.match((await api.preview(item.threadId, draft)).message, /source offsets/);
console.log("Reader/pick/note: exact free-sentence point ID, quote, voice and version round-tripped");

state = decisionPress(showDecisions(state), 6, "changes").state;
assert.ok(countdownDue(state, 5_006));
const sent = await api.send(item.threadId, saved, randomUUID());
assert.ok(sent.ok && sent.delivered === "sample");
console.log("Send change: sample accepted after the undo window");

state = openLive({ ...state, notes: [] }, item, "Sample: changes sent");
let missingWhileWaiting = false;
for (let i = 0; i < 50; i++) {
  try {
    const live = await api.live(item.threadId);
    state = acceptLive(state, live);
    if (newReplyId(state.live!)) {
      const reply = await api.deck(item.threadId);
      if (!("pending" in reply)) state = attachReply(state, reply);
      if (state.live?.reply) break;
    }
  } catch (error) {
    if (!(error instanceof ApiFailure) || error.status !== 404) throw error;
    missingWhileWaiting = true;
  }
  await sleep(250);
}
const reply = state.live?.reply;
assert.ok(reply && reply.sourceMessageId !== deck.sourceMessageId);
assert.match(pageFor(state, Date.now()).pane ?? "", /New reply/);
assert.equal(press(state, 7).effect?.type, "read-reply");
console.log(`Live/new reply: ${state.live?.snapshot.state}; ${missingWhileWaiting ? "404 while sample answer was pending; then " : ""}new reply offered`);

// SAMPLE has no active agent to steer. Exercise the real rejected wire request
// for a run that no longer exists and verify the rejection has no send effect.
assert.equal(state.live?.snapshot.runId, undefined);
assert.equal(!pageFor(state, 7).cues?.some(cue => cue.action === "steer"), true);
const steerText = (await api.voice(pcm)).text;
const rejected = await api.message(item.threadId, { intent: "steer", text: steerText, expectedRunId: randomUUID() }, randomUUID());
assert.equal(rejected.ok, false);
assert.equal(rejected.code, "run_finished");
console.log(`Steer: server replied ${rejected.code}; not sent (no live sample run)`);

// Check the UI result and explicit fallback with that actual response.
let steering = openLive(base, { ...item, kind: "working", runId: randomUUID() });
steering = press(steering, 8).state;
steering = messageHeard({ ...steering, transcribing: true, recordingStartedAt: null }, steerText, 9);
steering = applyMessageFailure(steering, rejected, 5_010);
assert.equal(steering.message?.input.text, steerText);
const fallback = press(steering, 5_011).state;
assert.equal(fallback.message?.input.intent, "reply");
assert.equal(fallback.message?.input.text, steerText);
assert.ok(fallback.message && allowMessageSend(fallback, 10_011));
const explicitReply = await api.message(fallback.message.threadId, fallback.message.input, fallback.message.requestKey);
assert.equal(deliveryWords(explicitReply, "reply"), "Sample: Started");
console.log("Steer fallback: nothing sent automatically; explicit Send as reply started with the preserved words");

state = startReading(openDeck(startReview(base, item), reply, false), true, 10);
while (state.screen === "reader" && state.reading?.reader.nextAt !== null) {
  state = tickReading(state, state.reading!.reader.nextAt!);
}
const recordedReply = decisionPress(showDecisions(state), 21, "reply").state;
state = messageHeard({ ...recordedReply, recordingStartedAt: null, transcribing: true }, (await api.voice(pcm)).text, 22);
const message = state.message;
assert.ok(message && allowMessageSend(state, 5_022));
const result = await api.message(message.threadId, message.input, message.requestKey);
assert.equal(deliveryWords(result, "reply"), "Sample: Started");
assert.deepEqual(await api.message(message.threadId, message.input, message.requestKey), result);
console.log("Reply: Sample: Started; replay of the same request key matched");

const approve = decisionPress(showDecisions(startReading(openDeck(startReview(base, item), reply, false))), 23, "approve").state;
assert.ok(allowMessageSend(approve, 5_023) && approve.message);
const { input, requestKey } = approve.message;
assert.equal(input.expectedMessageId, reply.sourceMessageId);
assert.equal(input.expectedSourceVersion, reply.sourceVersion);
const stale = await api.message(item.threadId, { ...input, expectedSourceVersion: "not-the-reviewed-version" }, randomUUID());
assert.equal(stale.code, "changed");
const approved = await api.message(item.threadId, input, requestKey);
assert.equal(deliveryWords(approved, "approve"), "Sample: Started");
assert.deepEqual(await api.message(item.threadId, input, requestKey), approved);
const repeated = await api.message(item.threadId, input, randomUUID());
assert.equal(repeated.code, "changed");
assert.match(repeated.error ?? "", /already approved/i);
console.log("Approve: stale version rejected; exact version accepted; duplicate approval rejected");
