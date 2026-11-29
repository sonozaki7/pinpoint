import assert from "node:assert/strict";
import { test } from "node:test";
import { validateEvenHubPageContainer } from "@evenrealities/even_hub_sdk";
import type { Deck, InboxItem } from "../../../shared/contract";
import { pageFor } from "../src/display";
import { createLayout, layoutFor, rebuildLayout } from "../src/even";
import { applyEdit, applySentenceVoice, doubleTap, initialState, moveFocus, openDeck, press, startReview, type State } from "../src/model";
import { startReading } from "../src/reading-flow";
import { sentenceFeedback } from "../src/sentence-feedback";
import { LINE_HEIGHT, textWidth } from "../src/textfit";

const original = [
  "A quick note for the Pinpoint beta walkthrough.",
  "You can install Pinpoint from the Even store.",
  "Keep the desk running on your Mac, then connect Pinpoint with its one-time code.",
  "Start by opening a short review and checking that it came from your paired desk.",
].join("\n");
const quote = "You can install Pinpoint from the Even store.";
const item: InboxItem = { threadId: "gmail:test", title: "Beta walkthrough", app: "gmail", project: "Fixture", attention: "report",
  summary: "Draft", updatedAt: "2026-01-01", pointCount: 1, draftNotes: 0, deckReady: true };
const deck: Deck = { threadId: item.threadId, title: item.title, attention: "report", headline: "Draft",
  sourceMessageId: "draft-1", sourceVersion: "version-1", sourceText: original, recipient: "self@example.com",
  createdAt: item.updatedAt, splitter: "fixture", points: [{ id: "p1", index: 1, kind: "draft", quote, glance: "Install beta" }] };
function picked(): State {
  const source = startReading(openDeck(startReview({ ...initialState({ demo: true, loading: false }), inbox: [item], worn: true }, item), deck), true);
  let state = press(source, 0).state;
  for (let n = 0; n < 8 && state.reading!.selected!.quote !== quote; n++) state = moveFocus(state, 1);
  assert.equal(state.reading!.selected!.quote, quote);
  return state;
}
function edited(after: string, transcript: string): State {
  const state = applySentenceVoice({ ...picked(), recordingStartedAt: null, transcribing: true }, transcript, 0);
  return applyEdit(state, { ok: true, pointId: "p1", before: quote, after, method: "say" });
}
function contained(state: State) {
  const page = pageFor(state, 0);
  assert.ok((page.body?.length ?? 0) <= 6);
  for (const mode of ["text", "icons"] as const) {
    assert.doesNotThrow(() => validateEvenHubPageContainer(createLayout(page, mode)));
    assert.doesNotThrow(() => validateEvenHubPageContainer(rebuildLayout(page, mode)));
    const layout = layoutFor(page, mode);
    assert.ok(layout.text.length <= 8);
    assert.ok((layout.images?.length ?? 0) <= 4);
    const footer = [...layout.text.filter(box => box.name === "footer"), ...(layout.images ?? []).filter(box => box.name.startsWith("ico-gestures"))];
    assert.ok(footer.length);
    const footerTop = Math.min(...footer.map(box => box.y));
    for (const box of layout.text.filter(box => box.name.startsWith("body"))) {
      assert.ok(box.y + box.height <= footerTop, `${mode}: ${box.name} overlaps the gesture footer`);
      assert.ok(box.content.split("\n").length * LINE_HEIGHT <= box.height);
      for (const line of box.content.split("\n")) assert.ok(textWidth(line) <= box.width, line);
    }
  }
  return page;
}

test("native Gmail feedback shows the replacement before the footer, not under a full original page", () => {
  const state = edited("Install the beta using the QR code.", "Say install the beta using the QR code.");
  const page = contained(state);
  assert.match(page.subtitle!, /Draft updated · 1\//);
  assert.match(page.pane!, /^Now: Install the beta using the QR code\./);
  assert.doesNotMatch(page.pane!, /A quick note for the Pinpoint beta walkthrough/);
  assert.match(page.pane!, /You said:/);
  assert.equal(state.reading!.reader.document.source, original);
  const resumed = doubleTap(state, 1).state;
  assert.equal(resumed.screen, "reader");
  assert.equal(resumed.reading!.reader.document.source, original);
  assert.equal(resumed.reading!.reader.pageIndex, state.reading!.reader.pageIndex);
});

test("long replacement, transcript and original quote are fully paged without truncation or moving the anchor", () => {
  const after = "Install the beta using the QR code. " + "Check the account, keep the paired desk running, and read the changed sentence before sending. ".repeat(7);
  const transcript = "Say install the beta using the QR code. " + "Keep the setup explanation and the device-testing qualification in the message. ".repeat(6);
  let state = edited(after, transcript);
  const feedback = sentenceFeedback(state)!;
  assert.ok(feedback.pages.length > 4);
  assert.ok(feedback.source.includes(after));
  assert.ok(feedback.source.includes(transcript));
  assert.ok(feedback.source.includes(quote));
  const anchor = state.reading!.selected;
  const output: string[] = [];
  for (let n = 0; n < feedback.pages.length; n++) {
    const page = contained(state);
    assert.match(page.subtitle!, new RegExp(`${n + 1}/${feedback.pages.length}$`));
    assert.equal(page.cues!.find(cue => cue.gesture === "swipe")?.action, "page");
    output.push(...page.body!.map(row => row.text));
    state = moveFocus(state, 1);
    assert.equal(state.reading!.selected, anchor);
    assert.equal(state.reading!.reader.document.source, original);
  }
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  assert.equal(normalize(output.join(" ")), normalize(feedback.source));
  assert.doesNotMatch(output.join(" "), /\.\.\.|…/);
  assert.equal(sentenceFeedback(state)!.index, feedback.pages.length - 1);
  state = applyEdit(state, { ok: true, pointId: "p1", before: quote, after: "A fresh replacement.", method: "say" });
  assert.equal(sentenceFeedback(state)!.index, 0, "a new edit starts at its actual replacement, never a prior detail page");
});

test("a failed unsaved note fits as paged feedback and never claims a draft update", () => {
  const note = applySentenceVoice({ ...picked(), recordingStartedAt: null, transcribing: true }, "Keep every one of these spoken words. ".repeat(12), 0);
  const state = applyEdit({ ...note, pendingReview: "unsaved" }, { ok: false, pointId: "p1", before: quote, error: "Notes didn't save. Nothing sent." });
  const feedback = sentenceFeedback(state)!;
  assert.ok(feedback.pages.length > 1);
  assert.match(contained(state).pane!, /^Notes didn't save\. Nothing sent\./);
  assert.doesNotMatch(contained(state).subtitle!, /Draft updated/);
});


test("starting a new dictation never shows the previous edit as the new result", () => {
  const state = edited("Install the beta using the QR code.", "Say install the beta using the QR code.");
  const recording = press(state, 100).state;
  assert.equal(sentenceFeedback(recording), null);
  const page = pageFor(recording, 100);
  assert.match(page.subtitle!, /Recording/);
  assert.doesNotMatch(page.subtitle!, /Draft updated/);
  assert.doesNotMatch(page.pane!, /Now:/);
  assert.ok((page.body?.length ?? 0) <= 7);
  for (const mode of ["text", "icons"] as const) {
    const layout = layoutFor(page, mode);
    assert.ok(layout.text.filter(box => box.name.startsWith("body")).every(box => box.y + box.height <= 252));
  }
});


test("temporary status does not repaginate feedback and an unverified draft never claims a new update", () => {
  const state = edited("Install the beta using the QR code.", "Say install the beta using the QR code.");
  const flashed = { ...state, flash: { text: "Kept locally", until: 100 } };
  assert.equal(sentenceFeedback(flashed)!.source, sentenceFeedback(state)!.source);
  const blocked = { ...state, draftCheckFailed: true };
  assert.match(sentenceFeedback(blocked)!.title, /Can't check notes/);
  assert.doesNotMatch(pageFor(blocked, 0).subtitle!, /Draft updated/);
});
