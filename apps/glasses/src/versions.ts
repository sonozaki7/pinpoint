import type { Deck } from "../../../shared/contract";

export function versionOf(deck: Deck): string | undefined {
  const version = deck.sourceVersion;
  return typeof version === "string" && version.trim() ? version : undefined;
}

export function sameSource(deck: Deck, snapshot: { sourceMessageId?: string; sourceVersion?: string }): boolean {
  return snapshot.sourceMessageId === deck.sourceMessageId && snapshot.sourceVersion === versionOf(deck);
}
