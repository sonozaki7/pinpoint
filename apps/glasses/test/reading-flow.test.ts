import { strict as assert } from "node:assert";
import { test } from "node:test";
import { validateEvenHubPageContainer } from "@evenrealities/even_hub_sdk";
import type { Deck, InboxItem } from "../../../shared/contract";
import { WORKDAY_FIXTURES } from "../../../shared/workday-demo";
import {
  adoptInbox, doubleTap, initialState, mergeDeck, moveFocus, openDeck, press,
  startReview, wearChanged, type State,
} from "../src/model";
import { MockPinpointApi } from "../src/mock";
import {
  moveReading, pauseReading, readingPoints, reviewReadingPoint, startReading,
  tickReading, toggleReading,
} from "../src/reading-flow";
import { createReader, readerPageForOffset } from "../src/reader";
import { MENU, pageFor } from "../src/display";
import { createLayout, layoutFor, rebuildLayout } from "../src/even";
import { LINE_HEIGHT, textWidth } from "../src/textfit";

function reviewOf(threadId = "handover-reply", full = true): State {
  const fixture = WORKDAY_FIXTURES.find(entry => entry.thread.threadId === threadId)!;
  assert.ok(fixture, "known coherent workday fixture");
  const item: InboxItem = {
    ...fixture.thread, summary: fixture.deck.headline, deckReady: true,
    pointCount: fixture.deck.points.length, draftNotes: 0,
  };
  const inbox = adoptInbox(initialState({ demo: true, loading: false }), [item], { demo: true, offline: false });
  const deck: Deck = structuredClone(fixture.deck);
  if (full) deck.sourceText = fixture.source.text;
  return openDeck(startReview(inbox, item), deck);
}

function pageContainingPoint(state: State, pointIndex: number): State {
  const reader = startReading(state);
  assert.ok(reader.reading && reader.deck);
  const quote = reader.deck.points[pointIndex]!.quote;
  const offset = reader.reading.reader.document.source.indexOf(quote);
  assert.ok(offset >= 0, "the point is grounded in the reading source");
  const pageIndex = readerPageForOffset(reader.reading.reader.document, offset);
  return moveReading(reader, pageIndex - reader.reading.reader.pageIndex);
}

test("full reader preserves the original output, even when a separate draft edit exists", () => {
  const review = reviewOf();
  review.notes = [{ pointId: "p3", verdict: "note", text: "Change 17:00 to 12:00", after: "I can hand over at 12:00." }];
  const state = startReading(review);
  assert.equal(state.screen, "reader");
  assert.ok(state.reading?.full);
  const source = WORKDAY_FIXTURES[0]!.source.text;
  assert.equal(state.reading.reader.document.source, source);
  assert.equal(state.reading.reader.document.pages.map(page => page.sourceText).join(""), source);
  assert.equal(state.reading.reader.playing, false);
  assert.match(pageFor(state, 0).subtitle!, /Original output/);
  assert.doesNotMatch(pageFor(state, 0).subtitle!, /edited draft|current draft/i);
});

test("missing exact source is honestly labelled quoted excerpts, not full output", () => {
  const review = reviewOf("handover-reply", false);
  const state = startReading(review);
  assert.equal(state.reading?.full, false);
  assert.equal(state.reading?.reader.document.source, review.deck!.points.map(point => point.quote).join("\n\n"));
  assert.match(pageFor(state, 0).subtitle!, /Quoted excerpts/);
  assert.doesNotMatch(pageFor(state, 0).subtitle!, /Original output|Full output/);
  const empty: State = { ...review, deck: { ...review.deck!, sourceText: "", points: [] } };
  assert.equal(startReading(empty), empty, "empty work must not open a broken reader");
});

test("an unflagged sentence can be pinned from its actual page without marking other output read", () => {
  const review = reviewOf();
  const point = review.deck!.points[2]!;
  assert.equal(point.risk, undefined);
  assert.equal(point.flag, undefined);
  const state = pageContainingPoint(review, 2);
  assert.ok(readingPoints(state).includes(2));
  const playing = toggleReading(state, 1_000);
  const pinned = reviewReadingPoint(playing, 2);
  assert.equal(pinned.screen, "review");
  assert.equal(pinned.focus, 2);
  assert.equal(pinned.deck!.points[pinned.focus]!.quote, point.quote);
  assert.equal(pinned.routineOpen, true, "unflagged points remain individually reachable");
  assert.equal(pinned.reading?.reader.playing, false);
  assert.deepEqual(pinned.seen, review.seen);
  assert.deepEqual(pinned.notes, review.notes);
  const tapped = press(pinned, 2_000);
  assert.equal(tapped.effect?.type, "record-start", "the next deliberate tap comments on that point");
});

test("a page with no matching quoted point cannot silently choose a nearby anchor", () => {
  const state = startReading(reviewOf());
  assert.ok(state.reading);
  const unrelated: State = { ...state, reading: { ...state.reading, reader: createReader("This introductory passage is not a quote in the review deck.") } };
  assert.deepEqual(readingPoints(unrelated), []);
  assert.equal(reviewReadingPoint(unrelated, 2), unrelated);
  assert.equal(pageFor(unrelated, 0).menu.some(entry => entry.id >= MENU.readPoint), false);
});

test("review anchors require the same thread as well as the source version", () => {
  const state = pageContainingPoint(reviewOf(), 2);
  const wrongVersion: State = { ...state, deck: { ...state.deck!, sourceMessageId: "different-source-version" } };
  assert.deepEqual(readingPoints(wrongVersion), []);
  assert.equal(reviewReadingPoint(wrongVersion, 2), wrongVersion);
  const wrongThread: State = { ...state, deck: { ...state.deck!, threadId: "another-thread-with-a-provider-local-message-id" } };
  assert.deepEqual(readingPoints(wrongThread), []);
  assert.equal(reviewReadingPoint(wrongThread, 2), wrongThread);
});

test("auto reading advances pages but never records approval, sends, or marks more points seen", () => {
  const review = reviewOf();
  let state = startReading(review, true, 1_000);
  const initial = { notes: state.notes, seen: state.seen, drafts: state.drafts, resolved: state.resolved };
  assert.equal(state.reading?.reader.playing, true);
  for (let n = 0; n <= state.reading!.reader.document.pages.length; n++) {
    if (!state.reading!.reader.playing) break;
    state = tickReading(state, state.reading!.reader.nextAt!);
  }
  assert.equal(state.screen, "decision");
  assert.equal(state.reading?.reader.atEnd, true);
  assert.equal(state.reading?.reader.playing, false);
  assert.equal(state.countdownStartedAt, null);
  assert.equal(state.pendingSend, null);
  assert.equal(state.sending, false);
  assert.equal(state.sent, false);
  assert.deepEqual({ notes: state.notes, seen: state.seen, drafts: state.drafts, resolved: state.resolved }, initial);
});

test("manual pages, pause and taking off the glasses stop the reader clock", () => {
  const playing = toggleReading(startReading({ ...reviewOf(), worn: true }), 1_000);
  const manual = moveFocus(playing, 1);
  assert.equal(manual.reading?.reader.pageIndex, 1);
  assert.equal(manual.reading?.reader.playing, false);
  assert.equal(manual.reading?.reader.nextAt, null);
  const paused = pauseReading(playing);
  assert.equal(paused.reading?.reader.playing, false);
  assert.equal(paused.reading?.reader.nextAt, null);
  assert.equal(tickReading(paused, 10_000_000).reading?.reader.pageIndex, paused.reading?.reader.pageIndex);
  const off = wearChanged(playing, false);
  assert.equal(off.state.reading?.reader.playing, false);
  assert.equal(off.state.reading?.reader.nextAt, null);
  assert.equal(off.effect, undefined, "taking off while only reading does not send or start an action");
});

test("back/continue preserves a paused same-version bookmark, while changed text resets it", () => {
  const atPage = moveReading(startReading(reviewOf()), 2);
  assert.equal(atPage.reading?.reader.pageIndex, 2);
  const picking = press(toggleReading(atPage, 1_000), 1_100).state;
  assert.equal(picking.screen, "sentence");
  assert.equal(picking.reading?.reader.playing, false);
  const back = doubleTap(picking, 1_200).state;
  assert.equal(back.screen, "reader");
  assert.equal(back.reading?.reader.playing, true);
  const continued = startReading(back);
  assert.equal(continued.reading?.reader.pageIndex, 2);
  assert.equal(continued.reading?.reader.playing, false);
  const revisedText = startReading({ ...back, deck: { ...back.deck!, sourceText: "A refreshed source with a different version of the work." } });
  assert.equal(revisedText.reading?.reader.pageIndex, 0);
  assert.notEqual(revisedText.reading?.reader.document.source, continued.reading?.reader.document.source);
  const revisedId = startReading({ ...back, deck: { ...back.deck!, sourceMessageId: "revised-source" } });
  assert.equal(revisedId.reading?.reader.pageIndex, 0);
  assert.equal(revisedId.reading?.sourceMessageId, "revised-source");
});

test("a matching source refresh invalidates reading, while an unrelated deck cannot interrupt it", () => {
  const state = toggleReading(moveReading(startReading(reviewOf()), 1), 1_000);
  const other = structuredClone(WORKDAY_FIXTURES[1]!.deck);
  assert.equal(mergeDeck(state, other), state, "ignore unrelated/background deck response before touching reading state");
  const changed = mergeDeck(state, { ...state.deck!, sourceMessageId: "new-source", sourceText: "Revised source." });
  assert.equal(changed.screen, "review");
  assert.equal(changed.reading, null);
});

test("full reading retains service identity and fits every native 576 by 288 page", () => {
  for (const fixture of WORKDAY_FIXTURES) {
    const initial = startReading(reviewOf(fixture.thread.threadId));
    for (let index = 0; index < initial.reading!.reader.document.pages.length; index++) {
      const state = moveReading(initial, index);
      const page = pageFor(state, 0);
      assert.equal(page.kind, "reader");
      assert.equal(page.visual?.lead?.app, fixture.thread.app);
      assert.ok(page.pane!.split("\n").length <= 6);
      for (const mode of ["text", "icons"] as const) {
        const layout = layoutFor(page, mode);
        for (const box of [...layout.text, ...(layout.images ?? [])]) {
          assert.ok(box.x >= 0 && box.y >= 0, `${fixture.thread.app}/${mode}: negative box`);
          assert.ok(box.x + box.width <= 576, `${fixture.thread.app}/${mode}: horizontal bounds`);
          assert.ok(box.y + box.height <= 288, `${fixture.thread.app}/${mode}: vertical bounds`);
        }
        for (const box of layout.text.filter(box => !box.capture)) {
          const lines = box.content.split("\n");
          const inner = box.width - 2 * (box.padding ?? (box.border ? 6 : 0));
          for (const line of lines) assert.ok(textWidth(line) <= inner, `${fixture.thread.app}/${mode}/${box.name}: ${textWidth(line)}px > ${inner}px: ${line}`);
          assert.ok(lines.length * LINE_HEIGHT <= box.height, `${fixture.thread.app}/${mode}/${box.name}: text height`);
        }
        assert.doesNotThrow(() => validateEvenHubPageContainer(createLayout(page, mode)));
        assert.doesNotThrow(() => validateEvenHubPageContainer(rebuildLayout(page, mode)));
      }
    }
  }
});

test("the actual offline workday API provides the exact output for all three service readers", async () => {
  const api = new MockPinpointApi({ extended: true, workday: true, sample: true });
  const inbox = await api.inbox();
  assert.equal(inbox.items.filter(item => item.kind !== "catch-up").length, 3);
  for (const fixture of WORKDAY_FIXTURES) {
    const deck = await api.deck(fixture.thread.threadId);
    assert.equal(deck.sourceText, fixture.source.text);
    assert.equal(deck.sourceMessageId, fixture.source.sourceMessageId);
    assert.equal(inbox.items.find(item => item.threadId === fixture.thread.threadId)?.app, fixture.thread.app);
  }
});
