import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readNoteHistory, storeNoteHistory } from "../src/note-history";
import type { SavedDraft } from "../src/model";

test("older notes survive reload under the same workspace key without appearing in another scope", () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) };
  const earlier: SavedDraft[] = [{ sourceMessageId: "same-id", sourceVersion: "old-version", seen: [],
    notes: [{ pointId: "s:0-8", quote: "Old text", text: "Keep my first note.", verdict: "object" }] }];
  assert.equal(storeNoteHistory("desk-a:demo-thread", earlier, storage), true);
  assert.deepEqual(readNoteHistory("desk-a:demo-thread", storage), earlier);
  assert.deepEqual(readNoteHistory("desk-b:demo-thread", storage), []);
  values.set("bad-history", "{");
  assert.deepEqual(readNoteHistory("bad-history", storage), []);
});

test("a failed archive write is detectable instead of being counted as saved", () => {
  const storage = { getItem: () => null, setItem: () => { throw new Error("Storage full"); } };
  assert.equal(storeNoteHistory("example", [{ notes: [], seen: [] }], storage), false);
});
