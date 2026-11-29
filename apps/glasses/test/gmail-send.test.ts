import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Deck, InboxItem, Note } from "../../../shared/contract";
import { pageFor } from "../src/display";
import { readGmailSendLock, startGmailSend, clearGmailSendLock } from "../src/gmail-send-lock";
import { backToInbox, collectDrafts, initialState, mergeDeck, openDeck, press,
  reviewSendUnconfirmed, startCountdown, startInboxCountdown, startReview } from "../src/model";
import { showDecisions, startReading } from "../src/reading-flow";
import { knownSendError, SEND_TEXT } from "../src/send-errors";

const item: InboxItem = {
  threadId: "gmail:test-draft", title: "Handoff", app: "gmail", project: "Mail", attention: "report",
  deckReady: true, pointCount: 1, draftNotes: 0, summary: "Draft", updatedAt: new Date(0).toISOString(),
};
const deck: Deck = {
  threadId: item.threadId, title: item.title, attention: item.attention, headline: item.summary,
  createdAt: item.updatedAt, recipient: "you", sourceMessageId: "test-draft-message", sourceVersion: "v1",
  sourceText: "We can hand off at five.", splitter: "test",
  points: [{ id: "p1", index: 1, quote: "We can hand off at five.", kind: "draft", glance: "Handoff at five" }],
};
const note: Note = { pointId: "p1", verdict: "note", text: "Change the handoff to noon.", after: "We can hand off at noon." };
function memory() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test("Gmail prioritizes server codes and understands the older desk's exact text", () => {
  for (const [code, expected] of [
    ["gmail_send_unconfirmed", SEND_TEXT.gmailUncertain],
    ["changed", SEND_TEXT.draft],
    ["gmail_format", SEND_TEXT.gmail],
    ["gmail_version_required", SEND_TEXT.gmail],
    ["gmail_send_guard", SEND_TEXT.gmail],
    ["gmail_already_sent", SEND_TEXT.gmailAlready],
  ] as const) {
    assert.equal(knownSendError({ code, error: "Do not display provider details" }, "gmail"), expected);
  }
  for (const error of [SEND_TEXT.gmailUncertain, SEND_TEXT.draft, SEND_TEXT.gmail, SEND_TEXT.gmailAlready]) {
    assert.equal(knownSendError({ error }, "gmail"), error);
  }
  assert.equal(knownSendError({ code: "desk_offline", error: SEND_TEXT.draft }, "gmail"), undefined);
  assert.equal(knownSendError({ status: 404 }, "gmail"), undefined);
  assert.equal(knownSendError({ error: SEND_TEXT.acceptedNoMode }), undefined);
});

test("an unconfirmed Gmail send survives reopen and refresh; only a different version can send", () => {
  const storage = memory();
  const key = "sample:test-draft";
  assert.equal(startGmailSend(key, deck, { notes: [note], seen: ["p1"] }, storage), true);
  assert.equal(startGmailSend(key, deck, { notes: [], seen: [] }, storage), false, "a reload while sending cannot start another dispatch");
  assert.equal(readGmailSendLock("another-desk", deck, storage), undefined);
  const lock = readGmailSendLock(key, deck, storage)!;
  assert.deepEqual(lock.notes, [note]);

  const inbox = { ...initialState({ demo: false, loading: false }), inbox: [item], legacyReview: false };
  const open = () => openDeck(collectDrafts(startReview(inbox, item), deck, lock), deck, false);
  let state = open();
  assert.equal(reviewSendUnconfirmed(state), true);
  assert.deepEqual(state.notes, [note]);
  assert.doesNotMatch(pageFor(state, 0).menu.map(x => x.label).join(), /Send review|Clear notes/);
  assert.doesNotMatch(pageFor(state, 0).rows.map(x => x.text).join(), /Send/);
  assert.equal(startCountdown(state, 100), state);
  state = showDecisions(startReading(state, false));
  assert.match(pageFor(state, 0).pane ?? "", /Send unconfirmed\. Check Gmail\./);
  assert.doesNotMatch(pageFor(state, 0).pane ?? "", /Send edited email|Send email|Check the thread/);
  assert.notEqual(press(state, 100).state.screen, "countdown");

  const back = backToInbox(state);
  assert.doesNotMatch(pageFor(back, 0).menu.map(x => x.label).join(), /Agree & send/);
  assert.equal(startInboxCountdown(back, item, 100), back);
  assert.equal(reviewSendUnconfirmed(openDeck(startReview(back, item), deck)), true);
  assert.equal(reviewSendUnconfirmed(mergeDeck(open(), deck)), true);

  const fresh = { ...deck, sourceVersion: "v2" };
  assert.equal(readGmailSendLock(key, fresh, storage), undefined);
  const refreshed = mergeDeck(open(), fresh);
  assert.equal(reviewSendUnconfirmed(refreshed), false);
  assert.deepEqual(refreshed.notes, []);
  assert.deepEqual(refreshed.olderDrafts[deck.threadId]?.[0]?.notes, [note]);
  assert.equal(startCountdown(refreshed, 100).screen, "countdown");
  clearGmailSendLock(key, deck, storage);
  assert.equal(readGmailSendLock(key, deck, storage), undefined);
});

test("Gmail cannot dispatch when its send marker cannot be saved", () => {
  const storage = { ...memory(), setItem: () => { throw new Error("Storage unavailable"); } };
  assert.equal(startGmailSend("sample", deck, { notes: [], seen: [] }, storage), false);
});


test("only the newest save or edit reply is authoritative for the open draft", async () => {
  const { ReviewRevisions } = await import("../src/review-confirmation");
  const revisions = new ReviewRevisions();
  const older = revisions.begin();
  const newer = revisions.begin();
  revisions.resolve(newer, "exact-edit");
  revisions.resolve(older, "old-save");
  assert.equal(revisions.current(), "exact-edit");
  revisions.reset("replacement-deck");
  revisions.resolve(newer, "late-edit", "Failed");
  assert.equal(revisions.current(), "replacement-deck");
  assert.equal(revisions.problem, undefined);
  const failed = revisions.begin();
  revisions.resolve(failed, undefined, "Save failed");
  assert.equal(revisions.current(), undefined);
  assert.equal(revisions.problem, "Save failed");
});

test("confirmation binds to source and revision; same-version Gmail edits need a revision", async () => {
  const { confirmationFor } = await import("../src/review-confirmation");
  const draft = { threadId: deck.threadId, sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
    notes: [note], seen: [], updatedAt: deck.createdAt };
  assert.equal(confirmationFor(deck, draft, undefined, true), null);
  assert.equal(confirmationFor({ ...deck, sourceVersion: "fresh" }, draft, "old", true), null);
  assert.deepEqual(confirmationFor(deck, draft, "current", true), { sourceVersion: deck.sourceVersion, revision: "current" });
  // T3 and Notion saves on desks that don't yet issue revisions still work.
  for (const app of ["t3", "notion"] as const) {
    const versioned = { ...deck, threadId: app };
    assert.deepEqual(confirmationFor(versioned, { ...draft, threadId: app }),
      { sourceVersion: deck.sourceVersion, revision: undefined });
  }
});

test("the exact recipient fits both Gmail choice and countdown, and missing recipient blocks Send", async () => {
  const { gmailRecipientLines } = await import("../src/review-confirmation");
  const { layoutFor } = await import("../src/even");
  const widest = "w".repeat(64) + "@" + ["w".repeat(63), "w".repeat(63), "w".repeat(49), "example", "com"].join(".");
  for (const recipient of [undefined, "you", widest]) {
    const current = { ...deck, recipient, title: "Draft to a misleading name" };
    const base = initialState({ demo: false, loading: false });
    const state = showDecisions(startReading(openDeck(startReview(base, item), current), false));
    const page = pageFor(state, 0);
    if (!recipient) {
      assert.match(page.pane ?? "", /Open this draft in Gmail\./);
      assert.equal(press(state, 2).state.screen, "reader");
      continue;
    }
    const lines = gmailRecipientLines(recipient);
    assert.equal(lines.join(""), `To: ${recipient}`);
    const countdown = press(state, 2).state;
    assert.equal(countdown.screen, "countdown");
    for (const shown of [page, pageFor(countdown, 2)]) {
      assert.match(shown.pane ?? "", /To: /);
      const rendered = shown.body!.map(l => l.text).filter(line => lines.includes(line)).join("");
      assert.equal(rendered, `To: ${recipient}`);
      const layout = layoutFor(shown, "icons");
      assert.ok(layout.text.filter(box => box.name.startsWith("body")).every(box => box.y + box.height <= 252));
    }
  }
});
