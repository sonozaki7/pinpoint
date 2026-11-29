import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createReader, findReaderQuote, paginateReader, readerDwellMs, readerMove, readerPage, readerPageForOffset, readerPause, readerPlay, readerSetSpeed, readerTick, readerToggle, READER_MAX_DWELL_MS, READER_MIN_DWELL_MS } from "../src/reader";
import { textWidth } from "../src/textfit";

function assertLossless(source: string, maxPx = 160, maxLines = 3, maxChars = 30): void {
  const doc = paginateReader(source, { maxPx, maxLines, maxChars });
  assert.equal(doc.pages.map(page => page.sourceText).join(""), source);
  let offset = 0;
  for (const page of doc.pages) {
    assert.equal(page.start, offset);
    assert.equal(page.sourceText, source.slice(page.start, page.end));
    assert.equal(page.lines.map(line => line.sourceText).join(""), page.sourceText);
    assert.ok(page.lines.length <= maxLines);
    for (const line of page.lines) {
      assert.equal(line.sourceText, source.slice(line.start, line.end));
      assert.doesNotMatch(line.text, /[\r\n\u2028\u2029]/u);
      assert.ok(textWidth(line.text) <= maxPx, JSON.stringify(line));
      assert.ok(Array.from(line.text).length <= maxChars);
    }
    offset = page.end;
  }
  assert.equal(offset, source.length);
}

test("reading pages preserve every source character, including CRLF, blank lines and tabs", () => {
  assertLossless("  Release readiness:\r\n\tThe beta is ready for invited teams.\r\n\r\nSupport coverage starts Monday.  \nKeep this qualification.\r\n");
  assertLossless("a\nb\nc\n\nd\n\n\ne");
  assertLossless(" \t \r\n\r\n  ");
  assert.deepEqual(paginateReader("a\n\n  b", { maxLines: 5 }).pages[0]?.lines.map(line => line.text), ["a", "", "  b"]);
});

test("long words and URLs are continued rather than truncated or ellipsized", () => {
  const source = "https://example.com/" + "verylongidentifier".repeat(24) + " then the final sentence is still here.";
  assertLossless(source);
  const doc = paginateReader(source, { maxPx: 140, maxLines: 2 });
  assert.ok(doc.pages.length > 4);
  assert.ok(doc.pages.at(-1)?.sourceText.endsWith("still here."));
  assert.ok(!doc.pages.some(page => page.displayText.includes("...")));
});

test("unicode graphemes remain intact and raw offsets map back to the original", () => {
  const source = "Résumé 👩🏽‍💻: cafe\u0301 日本語の文章。\r\nDecide after reading the full recommendation, not its headline.";
  assertLossless(source, 135, 2, 22);
  const doc = paginateReader(source, { maxPx: 135, maxLines: 2, maxChars: 22 });
  const boundaries = new Set([source.length, ...Array.from(new Intl.Segmenter("en", { granularity: "grapheme" }).segment(source), segment => segment.index)]);
  for (const page of doc.pages) for (const line of page.lines) {
    assert.ok(boundaries.has(line.start));
    assert.ok(boundaries.has(line.end));
  }
});

test("five default lines fit the G2 body width without reducing source to summaries", () => {
  const source = "The agent recommends a Friday beta for invited teams. Monday gives support coverage, but delays the pilot. " .repeat(15);
  const doc = paginateReader(source);
  assert.ok(doc.pages.length > 1);
  assert.ok(doc.pages.every(page => page.lines.length <= 5 && page.lines.every(line => textWidth(line.text) <= 534)));
  assert.equal(doc.pages.map(page => page.sourceText).join(""), source);
});

test("word boundaries are preferred to cutting a word when a word fits the next line", () => {
  const doc = paginateReader("Alpha beta gamma delta epsilon.", { maxPx: 140, maxLines: 5 });
  assert.ok(doc.pages[0]?.lines.every(line => !/^\w{1,2}$/.test(line.text)), "words should stay together when they fit");
});

test("quote anchoring is exact, repeated matches are deterministic, and page offsets are half-open", () => {
  const source = "first line.\nKeep Friday.\nsecond context.\nKeep Friday.\nlast line.";
  const doc = paginateReader(source, { maxLines: 1 });
  const first = findReaderQuote(doc, "Keep Friday.");
  assert.ok(first);
  const second = findReaderQuote(doc, "Keep Friday.", first.end);
  assert.ok(second && second.start > first.start);
  assert.equal(findReaderQuote(doc, "Keep Monday."), null);
  assert.equal(findReaderQuote(doc, ""), null);
  const reader = createReader(source, { maxLines: 1, quote: "Keep Friday.", offset: first.end });
  assert.equal(readerPage(reader)?.start, second.start);
  assert.equal(readerPageForOffset(doc, doc.pages[1]!.start), 1);
  assert.equal(readerPageForOffset(doc, source.length), doc.pages.length - 1);
});

test("auto reading requires a deliberate start; pause and manual moves stop it", () => {
  const reader = createReader("First page.\nSecond page.\nThird page.", { maxLines: 1 });
  assert.equal(reader.playing, false);
  assert.equal(reader.nextAt, null);
  assert.equal(readerTick(reader, 100_000), reader);
  const playing = readerPlay(reader, 1_000);
  assert.equal(playing.playing, true);
  assert.ok(playing.nextAt! > 1_000);
  assert.equal(readerTick(playing, playing.nextAt! - 1).pageIndex, 0);
  const paused = readerPause(playing);
  assert.equal(paused.nextAt, null);
  assert.equal(readerToggle(playing, 2_000).playing, false);
  const moved = readerMove(playing, 1);
  assert.equal(moved.pageIndex, 1);
  assert.equal(moved.playing, false);
  assert.equal(moved.nextAt, null);
});

test("a delayed tick advances only one page, and the end stops without any action effect", () => {
  let reader = readerPlay(createReader("First.\nSecond.\nThird.", { maxLines: 1 }), 0);
  reader = readerTick(reader, 1_000_000);
  assert.equal(reader.pageIndex, 1);
  assert.ok(reader.nextAt! > 1_000_000, "new dwell starts now, not at the old stale deadline");
  reader = readerTick(reader, reader.nextAt!);
  assert.equal(reader.pageIndex, 2);
  assert.equal(reader.playing, true, "last page still receives its full reading dwell");
  reader = readerTick(reader, reader.nextAt!);
  assert.equal(reader.atEnd, true);
  assert.equal(reader.playing, false);
  assert.equal(reader.nextAt, null);
  assert.equal("effect" in reader, false);
  assert.equal("notes" in reader, false);
  assert.equal(readerMove(reader, -1).atEnd, false);
});

test("reading time scales with text and pace, with bounded dwell for empty/huge pages", () => {
  const short = paginateReader("Read this.").pages[0]!;
  const long = paginateReader("Read the exact recommendation, its evidence, and the qualifications before deciding what to change. ".repeat(3), { maxLines: 20 }).pages[0]!;
  assert.ok(readerDwellMs(long, 150) > readerDwellMs(short, 150));
  assert.ok(readerDwellMs(long, 100) > readerDwellMs(long, 200));
  assert.equal(readerDwellMs({ ...short, displayText: "", wordCount: 0 }), READER_MIN_DWELL_MS);
  assert.equal(readerDwellMs({ ...long, wordCount: 99_999 }), READER_MAX_DWELL_MS);
});

test("changing pace restarts the current dwell only when already playing", () => {
  const paused = createReader("Read the full recommendation before choosing.");
  const slower = readerSetSpeed(paused, 120, 1_000);
  assert.equal(slower.wpm, 120);
  assert.equal(slower.playing, false);
  assert.equal(slower.nextAt, null);
  const playing = readerPlay(slower, 1_000);
  const faster = readerSetSpeed(playing, 180, 2_000);
  assert.equal(faster.pageIndex, playing.pageIndex);
  assert.equal(faster.nextAt, 2_000 + readerDwellMs(readerPage(faster)!, 180));
  assert.equal(faster.playing, true);
  assert.throws(() => readerSetSpeed(playing, 400, 0), /pace/);
});

test("empty sources are safe; invalid layout or clocks fail explicitly instead of hanging", () => {
  const empty = createReader("");
  assert.equal(readerPage(empty), undefined);
  assert.equal(readerPlay(empty, 0).playing, false);
  assert.equal(readerMove(empty, 1).atEnd, true);
  assert.throws(() => paginateReader("W", { maxPx: 1 }), /grapheme/);
  assert.throws(() => paginateReader("text", { maxLines: 0 }), /positive integer/);
  assert.throws(() => paginateReader("text", { maxChars: 0 }), /positive integer/);
  assert.throws(() => paginateReader("text", { measure: () => NaN }), /measurement/);
  assert.throws(() => createReader("text", { wpm: 0 }), /pace/);
  assert.throws(() => readerPlay(empty, NaN), /clock/);
  assert.throws(() => readerTick(empty, Infinity), /clock/);
});


test("sentence wrapping keeps times and decimal numbers together when they fit", () => {
  const source = "I can hand over the Aster pilot on Friday at 17:00, including a short walkthrough. Version 1.25 is ready.";
  const doc = paginateReader(source);
  const lines = doc.pages.flatMap(page => page.lines).map(line => line.text);
  assert.ok(lines.some(line => line.includes("17:00")));
  assert.ok(lines.some(line => line.includes("1.25")));
  assert.ok(!lines.some(line => line.endsWith("17:") || line.endsWith("1.")));
  assert.equal(doc.pages.map(page => page.sourceText).join(""), source);
});
