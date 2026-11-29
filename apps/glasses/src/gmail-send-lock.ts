import type { Deck } from "../../../shared/contract";
import type { SavedDraft } from "./model";
import { readNoteHistory, storeNoteHistory } from "./note-history";
import { sameSource, versionOf } from "./versions";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function lockKey(scope: string, deck: Deck): string {
  return scope + ":gmail-send:" + JSON.stringify([deck.sourceMessageId, versionOf(deck)]);
}

/** The marker is local to this workspace and exactly the draft that was shown. */
export function readGmailSendLock(scope: string, deck: Deck, storage?: Store): SavedDraft | undefined {
  return readNoteHistory(lockKey(scope, deck), storage).find(draft => draft.sendUnconfirmed && sameSource(deck, draft));
}

export function startGmailSend(scope: string, deck: Deck, draft: SavedDraft, storage?: Store): boolean {
  try {
    const store = storage ?? localStorage;
    const key = lockKey(scope, deck);
    // Even a marker our current build can't parse must not authorize another send.
    if (!deck.sourceMessageId || store.getItem(key) !== null) return false;
    return storeNoteHistory(key, [{
      ...draft, sourceMessageId: deck.sourceMessageId, sourceVersion: versionOf(deck), sendUnconfirmed: true,
    }], store);
  } catch {
    return false;
  }
}

export function clearGmailSendLock(scope: string, deck: Deck, storage?: Store): void {
  try { (storage ?? localStorage).removeItem(lockKey(scope, deck)); }
  catch { /* Fail closed: a later open still won't offer another send. */ }
}
