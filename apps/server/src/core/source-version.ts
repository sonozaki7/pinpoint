import { createHash } from 'node:crypto';
import type { AttentionSource } from './types.js';
import { redactPublic, redactSourceText } from './redact.js';

/** Use the exact id and complete text shown to the reader, not a summary or a trimmed copy. */
export function sourceVersion(sourceMessageId: string, text: string): string {
  return createHash('sha256').update(JSON.stringify([sourceMessageId, text])).digest('hex');
}

/** Build or format from the same safe text that the reader will get. Raw stays on the desk. */
export function displayedSource(source: AttentionSource): AttentionSource {
  const { sourceMessageId, text, blocks, ...details } = source;
  return {
    ...redactPublic(details),
    sourceMessageId,
    text: redactSourceText(text),
    ...(blocks ? { blocks: blocks.map((block) => ({
      id: block.id, text: redactSourceText(block.text),
    })) } : {}),
  };
}
