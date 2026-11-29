// Thin Bot API transport with three jobs:
//  - dry-run: every intended call is appended to a JSON-lines log, plausible fake ids returned
//  - rate limit: at most one call per second per chat, calls serialised per chat
//  - retry: reads may recover from network errors; writes only retry an explicit Telegram flood-control refusal
// The bot token only ever appears in the request URL; it is never logged or put in an error.
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { errorMessage } from '../core/errors.js';
import { redactSecrets } from '../core/redact.js';

export interface TelegramMessage {
  message_id: number;
  [key: string]: unknown;
}

interface TelegramResponse {
  ok: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

export interface TransportConfig {
  token: string;
  dryRun: boolean;
  logPath: string;
  allocateId: () => Promise<number>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Minimum gap between two calls in the same chat (default 1000 ms = 1 msg/s). */
  minIntervalMs?: number;
  maxRetries?: number;
}

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(redactSecrets(`${method} failed (${code || 'network'}): ${description}`));
    this.description = redactSecrets(description);
    this.name = 'TelegramApiError';
  }
}

class TelegramSendUnconfirmed extends TelegramApiError {
  readonly outcomeCode = 'send_unconfirmed';

  constructor(method: string, status = 0) {
    super(method, status, 'Send unconfirmed. Check Telegram.');
    this.name = 'TelegramSendUnconfirmed';
    this.message = this.description;
  }
}

const readMethods = new Set(['getChat', 'getMe', 'getForumTopicIconStickers', 'getUpdates']);

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class TelegramTransport {
  private readonly lastCallAt = new Map<string, number>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private logQueue: Promise<void> = Promise.resolve();
  private dirReady: Promise<void> | undefined;

  constructor(private readonly config: TransportConfig) {}

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.config.dryRun) {
      return (await this.dryRunCall(method, params)) as T;
    }
    const key = chatKey(params);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.liveCall<T>(method, params));
    this.queues.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async liveCall<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const key = chatKey(params);
    const minInterval = this.config.minIntervalMs ?? 1000;
    const sleep = this.config.sleep ?? defaultSleep;
    const now = this.config.now ?? Date.now;
    const doFetch = this.config.fetchImpl ?? fetch;
    const maxRetries = this.config.maxRetries ?? 3;
    const isRead = readMethods.has(method);

    for (let attempt = 0; ; attempt += 1) {
      const wait = minInterval - (now() - (this.lastCallAt.get(key) ?? 0));
      if (wait > 0) await sleep(wait);
      this.lastCallAt.set(key, now());

      let response: Response;
      try {
        response = await doFetch(`https://api.telegram.org/bot${this.config.token}/${method}`, {
          method: 'POST',
          ...(!isRead ? { redirect:'error' as const, signal:AbortSignal.timeout(20_000) } : {}),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
        });
      } catch (error) {
        // A dropped reply is not proof a Telegram message was never sent.
        if (!isRead) throw new TelegramSendUnconfirmed(method);
        const networkError = new TelegramApiError(method, 0, `network error: ${errorMessage(error)}`);
        if (attempt < maxRetries) {
          await sleep(Math.min(1000 * 2 ** attempt, 5000));
          continue;
        }
        throw networkError;
      }

      const body = (await response.json().catch(() => undefined)) as TelegramResponse | undefined;
      if (response.ok && body?.ok === true && body.result !== undefined) return body.result as T;
      if (!isRead && (response.status >= 500 || body?.ok !== false ||
          response.status < 400 || response.status !== body.error_code)) {
        throw new TelegramSendUnconfirmed(method,response.status);
      }

      const code = body?.error_code ?? response.status;
      const description = body?.description ?? `HTTP ${response.status}`;
      const retryAfter = body?.parameters?.retry_after;

      // Only the documented unsuccessful flood-control response is proof of
      // refusal. An HTTP 5xx/HTML proxy reply never qualifies.
      // https://core.telegram.org/bots/api#responseparameters
      if (response.status === 429 && body?.ok === false && body.error_code === 429 &&
          typeof retryAfter === 'number' && Number.isSafeInteger(retryAfter) &&
          retryAfter >= 0 && retryAfter <= 60 && attempt < maxRetries) {
        await sleep(Math.max(1,retryAfter) * 1000);
        continue;
      }
      throw new TelegramApiError(method, code, description, retryAfter);
    }
  }

  private async dryRunCall(method: string, params: Record<string, unknown>): Promise<unknown> {
    const now = this.config.now ?? Date.now;
    await this.appendLog({ at: new Date(now()).toISOString(), method, params });
    return this.fakeResult(method, params);
  }

  private async fakeResult(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'createForumTopic':
        return { message_thread_id: await this.config.allocateId(), name: params.name };
      case 'sendMessage':
        return { message_id: await this.config.allocateId(), chat: { id: params.chat_id } };
      case 'editMessageText':
        return { message_id: params.message_id, chat: { id: params.chat_id } };
      case 'getForumTopicIconStickers':
        return [
          { emoji: '❗️', custom_emoji_id: '1001' },
          { emoji: '✅', custom_emoji_id: '1002' },
          { emoji: '‼️', custom_emoji_id: '1003' },
        ];
      case 'getChat':
        return { id: params.chat_id, title: 'Pinpoint Desk', is_forum: true };
      case 'answerCallbackQuery':
      case 'pinChatMessage':
      case 'unpinChatMessage':
      case 'editMessageReplyMarkup':
      case 'editForumTopic':
      case 'deleteForumTopic':
        return true;
      case 'getMe':
        return { id: 1000001, is_bot: true, first_name: 'Pinpoint', username: 'pinpoint_bot' };
      case 'getUpdates':
        return [];
      default:
        return true;
    }
  }

  private appendLog(entry: { at: string; method: string; params: Record<string, unknown> }): Promise<void> {
    this.logQueue = this.logQueue
      .then(async () => {
        await this.ensureDir();
        await appendFile(this.config.logPath, `${JSON.stringify(entry)}\n`, 'utf8');
      })
      .catch((error: unknown) => {
        console.error(`[telegram] dry-run log write failed: ${errorMessage(error)}`);
      });
    return this.logQueue;
  }

  private ensureDir(): Promise<void> {
    if (!this.dirReady) {
      this.dirReady = mkdir(dirname(this.config.logPath), { recursive: true }).then(() => undefined);
    }
    return this.dirReady;
  }
}

function chatKey(params: Record<string, unknown>): string {
  return params.chat_id === undefined ? 'global' : String(params.chat_id);
}
