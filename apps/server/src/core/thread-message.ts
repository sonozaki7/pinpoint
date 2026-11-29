import { createHash, randomUUID } from 'node:crypto';
import type { ThreadMessageInput, ThreadMessageResult } from '../../../../shared/contract.js';

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const IDEMPOTENCY_HEADER = 'Idempotency-Key';

export function validRequestKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

export function messageFailure(
  threadId: string,
  code: NonNullable<ThreadMessageResult['code']>,
  error: string,
): ThreadMessageResult {
  return { ok: false, threadId, code, error };
}

export function messageStatus(result: ThreadMessageResult) {
  if (result.ok) return 200;
  switch (result.code) {
    case 'changed':
    case 'run_finished': return 409;
    case 'not_allowed': return 403;
    case 'unsupported': return 422;
    default: return 502;
  }
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** T3 deduplicates command IDs. Explicit request keys survive desk restarts there. */
export function stableUuid(key: string): string {
  const h = hash(key);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function messageRequestIdentity(threadId: string, input: ThreadMessageInput, deviceId: string, key: string) {
  const keyHash = hash(JSON.stringify(['pinpoint-message', key]));
  const fingerprint = hash(JSON.stringify([
    deviceId, threadId, input.intent, input.text, input.expectedMessageId,
    input.expectedSourceVersion, input.expectedRunId,
  ]));
  const legacyKey = hash(JSON.stringify([threadId, deviceId, key, null]));
  return {
    keyHash, fingerprint,
    commandId: stableUuid(`command:${keyHash}`),
    messageId: stableUuid(`message:${keyHash}`),
    modeId: stableUuid(`mode:${keyHash}`),
    legacyCommandId: stableUuid(`command:${legacyKey}`),
    legacyFingerprint: hash(JSON.stringify([input.expectedRunId, input.text?.trim()])),
  };
}

interface Entry {
  digest: string;
  result: Promise<ThreadMessageResult>;
  expires: number;
}

/** Short replay window for old clients; longer with a key. Pending writes aren't evicted. */
export class ThreadMessageReplay {
  private readonly entries = new Map<string, Entry>();

  run(
    threadId: string,
    input: ThreadMessageInput,
    deviceId: string,
    requestKey: string | undefined,
    write: (ids: { commandId: string; messageId: string; modeId: string }) => Promise<ThreadMessageResult>,
  ): Promise<ThreadMessageResult> {
    const digest = hash(JSON.stringify([input.intent, input.text, input.expectedMessageId, input.expectedSourceVersion, input.expectedRunId]));
    const key = hash(JSON.stringify([threadId, deviceId, requestKey ?? null, requestKey ? null : digest]));
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (entry.expires <= now) this.entries.delete(id);
    }
    const existing = this.entries.get(key);
    if (existing) {
      return existing.digest === digest ? existing.result :
        Promise.resolve(messageFailure(threadId, 'changed', 'Request key already used.'));
    }
    if (this.entries.size >= 1024) {
      return Promise.resolve(messageFailure(threadId, 'failed', 'Too many sends. Try again soon.'));
    }
    const ids = {
      commandId: requestKey ? stableUuid(`command:${key}`) : randomUUID(),
      messageId: requestKey ? stableUuid(`message:${key}`) : randomUUID(),
      modeId: requestKey ? stableUuid(`mode:${key}`) : randomUUID(),
    };
    const entry: Entry = {
      digest,
      expires: Infinity,
      result: Promise.resolve().then(() => write(ids)).finally(() => {
        entry.expires = Date.now() + (requestKey ? 15 * 60_000 : 30_000);
      }),
    };
    this.entries.set(key, entry);
    return entry.result;
  }
}
