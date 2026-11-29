import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Deck, Note, ReviewDraft } from '../../../../shared/contract.js';
import { HttpError } from './errors.js';
import { containsPrivateText, redactDisplayText, redactSourceText } from './redact.js';
import { isFreeSentence, requireSentence, validateSentenceDraft } from './sentences.js';
import { sourceVersion } from './source-version.js';
import { makeGlance } from './text.js';
import type { AttentionSource } from './types.js';

/** Keep fresh review proof available to the T3 client's final socket preflight. */
export const reviewDispatch = new AsyncLocalStorage<{
  threadId: string;
  source: AttentionSource;
  answerCommandId?: string; // tied to the durable question reservation
  writes?: number; // present on durable review sends; counts accepted operations
}>();

export const REVIEW_CHANGED = 'Output changed. Review it again.';

export function reviewChanged(): HttpError {
  return new HttpError(409, REVIEW_CHANGED, 'changed');
}

/** The same source alone is not enough: a rebuild can give p1 a different meaning. */
export function deckBinding(deck: Deck, source: AttentionSource): string {
  return createHash('sha256').update(JSON.stringify([
    deck.sourceMessageId, deck.sourceVersion, deck.createdAt, source.question,
    deck.points.map(({id, index, kind, quote, anchor, questionId, options}) =>
      [id, index, kind, quote, anchor, questionId, options]),
  ])).digest('hex');
}

export function requireDeckSource(deck: Deck, source: AttentionSource): string {
  const displayed = redactSourceText(source.text);
  if (deck.sourceMessageId !== source.sourceMessageId ||
      deck.sourceVersion !== sourceVersion(source.sourceMessageId, displayed)) throw reviewChanged();
  if (source.question && source.question.questions.some(({id, options}) => {
    const point = deck.points.find((candidate) => candidate.kind === 'question' && candidate.questionId === id);
    const shownOptions = options.map((option) => makeGlance(redactDisplayText(option), 24)).filter(Boolean).slice(0, 4);
    return !point || JSON.stringify(point.options ?? []) !== JSON.stringify(shownOptions);
  })) throw reviewChanged();
  return displayed;
}

export function bindNotes(notes: Note[], deck: Deck, source: AttentionSource): Note[] {
  const displayed = requireDeckSource(deck, source);
  const bound = notes.map((note) => {
    if (isFreeSentence(note.pointId)) {
      if (note.verdict === 'answer') throw reviewChanged();
      const span = requireSentence(displayed, note);
      if (source.text.slice(span.start, span.end) !== span.quote || containsPrivateText(span.quote)) {
        throw new HttpError(409, 'This selection hides private text.', 'changed');
      }
      return {...note, quote: span.quote};
    }
    const point = deck.points.find((candidate) => candidate.id === note.pointId);
    if (!point?.quote || !source.text.includes(point.quote) || !displayed.includes(point.quote) ||
        (note.quote !== undefined && note.quote !== point.quote)) throw reviewChanged();
    if (containsPrivateText(point.quote)) throw new HttpError(409, 'This selection hides private text.', 'changed');
    if (source.app === 'notion' && source.blocks?.length) {
      const containing = source.blocks.filter((block) => block.text.includes(point.quote));
      if (containing.length !== 1 || (point.anchor && point.anchor !== containing[0]!.id)) throw reviewChanged();
    }
    if (note.verdict === 'answer') {
      const question = source.question?.questions.find((item) => item.id === point.questionId);
      if (point.kind !== 'question' || !note.option || !question ||
          !point.options?.includes(note.option) ||
          question.options.filter((option) => makeGlance(redactDisplayText(option), 24) === note.option).length !== 1) {
        throw reviewChanged();
      }
    }
    return {...note, quote: point.quote};
  });
  validateSentenceDraft({
    threadId: deck.threadId, sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
    notes: bound, seen: [], updatedAt: deck.createdAt,
  }, source, {requireVersion: true});
  return bound;
}

/** Saved drafts without server-owned proof are retained but cannot be delivered. */
export function verifySavedNotes(draft: ReviewDraft, deck: Deck, source: AttentionSource): void {
  if (draft.notes.length === 0) return;
  if (draft.deckBinding !== deckBinding(deck, source) || !draft.sourceVersion ||
      draft.sourceVersion !== deck.sourceVersion || draft.sourceMessageId !== deck.sourceMessageId ||
      draft.notes.some((note) => !note.quote)) throw reviewChanged();
  try { bindNotes(draft.notes, deck, source); }
  catch { throw reviewChanged(); }
}

/** A legacy request has no version selector, so two shown decks are ambiguous. */
export class ShownReviewDecks {
  private readonly shown = new Map<string, {binding: string; ambiguous: boolean; versions: Map<string, string | null>}>();

  remember(key: string, deck: Deck, source: AttentionSource): void {
    const binding = deckBinding(deck, source);
    const previous = this.shown.get(key);
    if (previous?.binding === binding) return;
    // Do not evict and accidentally forget ambiguity for a delayed legacy save.
    if (!previous && this.shown.size >= 4096) return;
    const versions = previous?.versions ?? new Map<string, string | null>();
    if (deck.sourceVersion) {
      const known = versions.get(deck.sourceVersion);
      if (known !== undefined && known !== binding) versions.set(deck.sourceVersion, null);
      else if (versions.size < 16) versions.set(deck.sourceVersion, binding);
    }
    this.shown.set(key, {binding, ambiguous: Boolean(previous), versions});
  }

  matches(key: string, deck: Deck, source: AttentionSource, version?: string): boolean {
    const shown = this.shown.get(key);
    const binding = deckBinding(deck, source);
    return Boolean(shown && shown.binding === binding &&
      (version ? shown.versions.get(version) === binding : !shown.ambiguous));
  }
}
