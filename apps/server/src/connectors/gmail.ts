// Gmail integration: reads only the configured query (default: the demo
// label), replies in-thread and marks the original read. Plain fetch, OAuth
// token from GoogleAuth. Message bodies are never logged.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../core/errors.js';
import {
  ConnectorError,
  clampCount,
  type AccessTokenProvider,
  type DraftConnector,
  type DraftMessage,
  type EmailThread,
  type MailConnector,
} from './types.js';
import { requestJson, type FetchLike } from './http.js';

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1';
const DEFAULT_QUERY = 'label:pinpoint is:unread';
const DEFAULT_DRAFTS_QUERY = 'label:pinpoint';

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailPart {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id?: string;
  threadId?: string;
  internalDate?: string;
  snippet?: string;
  raw?: string;
  payload?: {
    headers?: GmailHeader[];
    mimeType?: string;
    body?: { data?: string };
    parts?: GmailPart[];
  };
}

interface GmailThread {
  id?: string;
  snippet?: string;
  messages?: GmailMessage[];
}

interface GmailThreadList {
  threads?: Array<{ id?: string; snippet?: string }>;
}

interface GmailDraft {
  id?: string;
  message?: GmailMessage;
}

interface GmailDraftList {
  drafts?: Array<{ id?: string; message?: { id?: string; threadId?: string } }>;
}

export interface GmailConnectorOptions {
  auth: AccessTokenProvider;
  /** GMAIL_QUERY: used when a caller passes an empty query. */
  query?: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}

export const GMAIL_OPEN = 'Open this draft in Gmail.';
export const GMAIL_CHANGED = 'Draft changed. Review it again.';
export const GMAIL_UNCONFIRMED = 'Send unconfirmed. Check Gmail.';
const GMAIL_ERROR_CODES = {
  [GMAIL_CHANGED]: 'changed',
  [GMAIL_OPEN]: 'gmail_format',
  [GMAIL_UNCONFIRMED]: 'gmail_send_unconfirmed',
  'Draft already sent.': 'gmail_already_sent',
  'Cannot safely send. Open Gmail.': 'gmail_send_guard',
} as const;

/** Core can return a safe message without the original error code. Restore it. */
export function gmailSendFailure(value: unknown) {
  const message = value instanceof Error ? value.message : value;
  if (typeof message === 'string' && Object.hasOwn(GMAIL_ERROR_CODES, message)) {
    return { error: message, code: GMAIL_ERROR_CODES[message as keyof typeof GMAIL_ERROR_CODES] };
  }
  if (value instanceof HttpError && (value.code === 'changed' || value.status === 404)) {
    return { error: GMAIL_CHANGED, code: 'changed' as const };
  }
  return undefined;
}

const MAX_REVIEW_RAW = 512 * 1024;

export interface GmailDraftSnapshot {
  draft: DraftMessage;
  /** Digest of the entire wire message plus draft/message/thread IDs. */
  version: string;
  // Undefined for mail whose MIME format Pinpoint cannot preserve.
  raw?: string;
  /** Exact address for confirmation, or 'you' for the verified main account. */
  recipient?: string;
}

export interface ReviewedDraftConnector extends DraftConnector {
  getReviewedDraft(id: string): Promise<GmailDraftSnapshot>;
  sendReviewedDraft(
    reviewed: GmailDraftSnapshot, body: string, dataDir: string,
  ): Promise<{ id: string; threadId: string; link: string }>;
}

export class GmailConnector implements MailConnector, ReviewedDraftConnector {
  private readonly auth: AccessTokenProvider;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;
  private readonly defaultQuery: string;

  constructor(options: GmailConnectorOptions) {
    this.auth = options.auth;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = options.baseUrl ?? GMAIL_BASE;
    this.defaultQuery = options.query?.trim() || DEFAULT_QUERY;
  }

  async listNeedsReply(opts: { query: string; max: number }): Promise<EmailThread[]> {
    const query = opts.query?.trim() || this.defaultQuery;
    const max = clampCount(opts.max, 1, 50, 5);
    const params = new URLSearchParams({ q: query, maxResults: String(max) });

    const list = await this.get<GmailThreadList>(`/users/me/threads?${params.toString()}`);
    const entries = Array.isArray(list?.threads) ? list.threads : [];
    const threads: EmailThread[] = [];

    for (const entry of entries) {
      if (!entry.id) continue;
      try {
        const full = await this.get<GmailThread>(
          `/users/me/threads/${encodeURIComponent(entry.id)}?format=full`,
        );
        const mapped = mapThread(full, entry.id);
        if (mapped) threads.push(mapped);
      } catch (error) {
        // One malformed thread must not hide the rest of the inbox.
        if (threads.length === 0 && entries.length === 1) throw error;
      }
      if (threads.length >= max) break;
    }

    if (threads.length === 0 && entries.length > 0) {
      throw new ConnectorError('gmail', 'gmail returned threads but none could be read');
    }
    return threads;
  }

  async sendReply(input: {
    threadId: string;
    messageId: string;
    to: string;
    subject: string;
    body: string;
  }): Promise<{ id: string; link: string }> {
    if (!input.threadId) throw new ConnectorError('gmail', 'reply has no thread id');
    const to = sanitizeHeader(input.to);
    if (!to || !to.includes('@')) throw new ConnectorError('gmail', 'reply has no valid recipient');
    const subject = sanitizeHeader(input.subject);
    const replySubject = /^re:/i.test(subject) ? subject : `Re: ${subject || '(no subject)'}`;

    const context = await this.replyContext(input.messageId);
    const rfcMessageId = context.messageId || `<${input.messageId}@mail.gmail.com>`;
    const references = context.references
      ? `${context.references} ${rfcMessageId}`.trim()
      : rfcMessageId;

    const raw = [
      `To: ${to}`,
      `Subject: ${replySubject}`,
      `In-Reply-To: ${rfcMessageId}`,
      `References: ${references}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      normalizeNewlines(input.body),
    ].join('\r\n');

    const sent = await this.post<{ id?: string; threadId?: string }>('/users/me/messages/send', {
      raw: Buffer.from(raw, 'utf8').toString('base64url'),
      threadId: input.threadId,
    });

    if (typeof sent?.id !== 'string' || !sent.id.trim()) {
      throw new HttpError(502, GMAIL_UNCONFIRMED, 'send_unconfirmed');
    }

    // The reply is already delivered at this point. A failed "mark read" must
    // not make the caller retry and send a duplicate, so it is best-effort.
    try {
      await this.post(`/users/me/messages/${encodeURIComponent(input.messageId)}/modify`, {
        removeLabelIds: ['UNREAD'],
      });
    } catch {
      // Keep the successful send; the owned thread is simply still unread.
    }

    return { id: sent.id, link: threadLink(input.threadId) };
  }

  // --- Gmail drafts: review an agent-authored draft, never compose one ----

  async listDrafts(opts: { query: string; max: number }): Promise<DraftMessage[]> {
    const query = opts.query?.trim() || DEFAULT_DRAFTS_QUERY;
    const max = clampCount(opts.max, 1, 20, 10);
    const params = new URLSearchParams({ q: query, maxResults: String(max) });
    const list = await this.get<GmailDraftList>(`/users/me/drafts?${params.toString()}`);
    const entries = Array.isArray(list?.drafts) ? list.drafts : [];
    const drafts: DraftMessage[] = [];
    for (const entry of entries) {
      if (!entry.id) continue;
      try {
        drafts.push(await this.getDraft(entry.id));
      } catch (error) {
        // One unreadable draft must not hide the others.
        if (entries.length === 1) throw error;
      }
      if (drafts.length >= max) break;
    }
    return drafts;
  }

  async getDraft(draftId: string): Promise<DraftMessage> {
    if (!draftId) throw new ConnectorError('gmail', 'draft has no id');
    const draft = await this.get<GmailDraft>(
      `/users/me/drafts/${encodeURIComponent(draftId)}?format=full`,
    );
    const mapped = mapDraft(draft, draftId);
    if (!mapped) throw new ConnectorError('gmail', 'gmail draft could not be read');
    return mapped;
  }

  private async getDraftWire(id: string, token?: string) {
    const result = await this.get<GmailDraft>(`/users/me/drafts/${encodeURIComponent(id)}?format=raw`, token);
    const message = result?.message;
    if (result?.id !== id || typeof message?.id !== 'string' || !message.id ||
        typeof message.threadId !== 'string' || !message.threadId) {
      throw new HttpError(409, GMAIL_CHANGED, 'changed');
    }
    const raw = typeof message.raw === 'string' ? message.raw : undefined;
    return { message, raw, version: reviewDigest(id, message.id, message.threadId, raw) };
  }

  private async mainAddress(token: string): Promise<string | undefined> {
    const profile = await this.get<{ emailAddress?: string }>('/users/me/profile', token).catch(() => undefined);
    const address = profile?.emailAddress;
    return typeof address === 'string' && strictMailbox(address) === address ? address : undefined;
  }

  async getReviewedDraft(id: string): Promise<GmailDraftSnapshot> {
    const token = await this.auth.accessToken();
    const { message, raw, version } = await this.getDraftWire(id, token);
    const mime = typeof raw === 'string' ? plainMime(raw) : null;
    const account = mime && raw !== undefined ? await this.mainAddress(token) : undefined;
    const recipient = mime && account ? visibleMailbox(mime.headers, account) : undefined;
    if (!mime || raw === undefined || !recipient) {
      // Preserve read-only access to unsupported drafts, but do not offer a
      // write path unless we can reproduce the entire raw message.
      return { draft: await this.getDraft(id), version };
    }
    const mapped = mapDraft({
      id, message: { ...message, payload: {
        headers: [...mime.headers].map(([name, value]) => ({ name, value })),
      } },
    }, id)!;
    return { draft: { ...mapped, body: mime.body }, version, raw, recipient };
  }

  async sendReviewedDraft(reviewed: GmailDraftSnapshot, body: string, dataDir: string) {
    const { id, messageId, threadId } = reviewed.draft;
    const mime = reviewed.raw !== undefined ? plainMime(reviewed.raw) : null;
    if (!mime || !dataDir || !reviewed.raw || !reviewed.recipient) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    if (reviewed.version !== reviewDigest(id, messageId, threadId, reviewed.raw) || mime.body !== reviewed.draft.body) {
      throw new HttpError(409, GMAIL_CHANGED, 'changed');
    }
    const token = await this.auth.accessToken();
    const account = await this.mainAddress(token);
    const recipient = account && visibleMailbox(mime.headers, account);
    if (!recipient) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    if (recipient !== reviewed.recipient) throw new HttpError(409, GMAIL_CHANGED, 'changed');
    const raw = body === mime.body ? reviewed.raw : replacePlainBody(mime, body);
    const journal = gmailSendJournal(dataDir, id);
    assertGmailNotSent(dataDir, id);

    // Compare every byte, as well as the Gmail revision and threading IDs.
    // Any unsupported intervening change is stale, not a chance to rebuild it.
    const current = await this.getDraftWire(id, token).catch((error: unknown) => {
      if (error instanceof ConnectorError && error.status === 404) {
        throw new HttpError(409, GMAIL_CHANGED, 'changed');
      }
      throw error;
    });
    if (current.version !== reviewed.version || !current.raw ||
        !Buffer.from(current.raw, 'base64url').equals(Buffer.from(reviewed.raw, 'base64url'))) {
      throw new HttpError(409, GMAIL_CHANGED, 'changed');
    }
    const payload = JSON.stringify({ id, message: { raw, threadId } });
    journal.reserve();
    try {
      // Google documents updating and sending the supplied raw message in
      // one request: https://developers.google.com/workspace/gmail/api/guides/drafts#send-drafts
      // Never send by ID alone, PUT first, follow redirects, or retry the POST.
      const response = await this.fetchImpl(`${this.baseUrl}/users/me/drafts/send`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: payload,
      });
      if (!response.ok) throw new Error('Gmail did not confirm the send.');
      const sent = await response.json() as { id?: string; threadId?: string };
      if (typeof sent?.id !== 'string' || !sent.id) throw new Error('Gmail did not confirm the send.');
      journal.sent();
      const actualThread = sent.threadId || threadId;
      return { id: sent.id, threadId: actualThread, link: threadLink(actualThread) };
    } catch {
      // The durable reservation remains after both a timeout and a crash.
      throw new HttpError(502, GMAIL_UNCONFIRMED, 'gmail_send_unconfirmed');
    }
  }

  // Legacy DraftConnector methods are deliberately not write paths. Gmail
  // review callers must supply an exact snapshot and use sendReviewedDraft.
  async updateDraft(_id: string, _body: string): Promise<{ id: string; link: string }> {
    throw new HttpError(409, GMAIL_OPEN, 'gmail_version_required');
  }

  async sendDraft(_id: string): Promise<{ id: string; threadId: string; link: string }> {
    throw new HttpError(409, GMAIL_OPEN, 'gmail_version_required');
  }

  private async replyContext(
    messageId: string,
  ): Promise<{ messageId: string; references: string }> {
    try {
      const meta = await this.get<GmailMessage>(
        `/users/me/messages/${encodeURIComponent(messageId)}` +
          '?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References',
      );
      const headers = headerMap(meta?.payload?.headers);
      const rfc = angleBrackets(headers['message-id'] ?? '');
      const refs = (headers['references'] ?? '')
        .split(/\s+/)
        .map((part) => angleBrackets(part))
        .filter(Boolean)
        .join(' ');
      return { messageId: rfc, references: refs };
    } catch {
      // Threading still works through threadId; headers are a nicety.
      return { messageId: '', references: '' };
    }
  }

  private async get<T>(path: string, token?: string): Promise<T> {
    return (await this.request<T>(path, undefined, token)) as T;
  }

  private async post<T = unknown>(path: string, body: unknown): Promise<T> {
    return (await this.request<T>(path, body)) as T;
  }

  private async request<T>(
    path: string,
    body?: unknown,
    accessToken?: string,
  ): Promise<T | null> {
    const token = accessToken ?? await this.auth.accessToken();
    return (await requestJson(this.fetchImpl, `${this.baseUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}` },
      body,
      label: 'gmail',
    })) as T | null;
  }
}

// Deliberately not a general RFC mailbox parser. Reject any address syntax
// whose meaning Pinpoint cannot display literally and unambiguously.
function strictMailbox(value: string): string | undefined {
  const simpleName = /^([A-Za-z0-9][A-Za-z0-9 .'-]{0,62}|"[A-Za-z0-9][A-Za-z0-9 .'-]{0,62}") <([^<>]+)>$/.exec(value);
  const address = simpleName?.[2] ?? value;
  if (address.length > 254) return undefined;
  const match = /^([A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*)@([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)$/.exec(address);
  if (!match || match[1]!.length > 64 || match[2]!.split('.').some((label) => /^xn--/i.test(label))) return undefined;
  return address;
}

function visibleMailbox(headers: ReadonlyMap<string, string>, account: string): string | undefined {
  if (headers.has('cc') || headers.has('bcc') ||
      [...headers.keys()].some((name) => name.startsWith('resent-'))) return undefined;
  const to = strictMailbox(headers.get('to') ?? '');
  if (!to) return undefined;
  if (headers.has('from') && !strictMailbox(headers.get('from')!)) return undefined;
  if (['reply-to', 'sender'].some((name) => headers.has(name) && strictMailbox(headers.get(name)!) !== account)) {
    return undefined;
  }
  return to === account ? 'you' : to;
}

/** Parse only single-part plain text, with a lossless body decode. */
function plainMime(raw: string) {
  if (raw.length > Math.ceil(MAX_REVIEW_RAW * 4 / 3) + 4 ||
      !/^[a-z0-9_-]+={0,2}$/i.test(raw)) return null;
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw.replace(/=+$/, '')) return null;
  const wire = bytes.toString('latin1');
  const separator = /\r\n\r\n|\n\n/.exec(wire);
  if (!separator) return null;
  const head = bytes.subarray(0, separator.index + separator[0].length);
  const eol = separator[0].startsWith('\r') ? '\r\n' : '\n';
  const headers = new Map<string, string>();
  let current: string | undefined;
  for (const line of wire.slice(0, separator.index).split(eol)) {
    if (/[^\t\x20-\x7e\x80-\xff]/u.test(line)) return null;
    if (/^[ \t]/.test(line) && current) {
      headers.set(current, `${headers.get(current)} ${line.trim()}`);
      continue;
    }
    const field = /^([!-9;-~]+):[ \t]*(.*)$/.exec(line);
    if (!field) return null;
    current = field[1]!.toLowerCase();
    if (headers.has(current)) return null;
    if (current.startsWith('content-') && current !== 'content-type' &&
        current !== 'content-transfer-encoding') return null;
    headers.set(current, field[2]!.trim());
  }
  const type = headers.get('content-type') ?? 'text/plain';
  const charsetMatch = /^text\/plain(?:\s*;\s*charset\s*=\s*(?:"(utf-8|us-ascii)"|(utf-8|us-ascii)))?$/i.exec(type);
  if (!charsetMatch || (headers.has('mime-version') && headers.get('mime-version') !== '1.0')) return null;
  if (![headers.get('to'), headers.get('cc'), headers.get('bcc')].some(Boolean) ||
      [...headers.keys()].some((name) => name.startsWith('resent-'))) return null;
  const charset = (charsetMatch[1] ?? charsetMatch[2])?.toLowerCase() ?? 'us-ascii';
  const encoding = (headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  const encoded = wire.slice(head.length);
  let decoded: Buffer;
  if (encoding === 'base64') {
    if (/[^a-z0-9+/=\r\n]/i.test(encoded)) return null;
    const compact = encoded.replace(/[\r\n]/g, '');
    decoded = Buffer.from(compact, 'base64');
    if (decoded.toString('base64') !== compact) return null;
  } else if (encoding === 'quoted-printable') {
    if (/[^\t\r\n\x20-\x7e]/.test(encoded) || /=(?![0-9a-f]{2}|\r?\n)/i.test(encoded)) return null;
    decoded = Buffer.from(encoded.replace(/=\r?\n/g, '')
      .replace(/=([0-9a-f]{2})/gi, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
  } else if (encoding === '7bit' || encoding === '8bit') {
    if (encoding === '7bit' && /[^\x00-\x7f]/.test(encoded)) return null;
    decoded = bytes.subarray(head.length);
  } else {
    return null;
  }
  const body = decoded.toString('utf8');
  if (!Buffer.from(body, 'utf8').equals(decoded) || !plainTextBody(body, charset)) return null;
  return { head, headers, eol, charset, encoding, body };
}

type PlainMime = NonNullable<ReturnType<typeof plainMime>>;

function plainTextBody(body: string, charset: string): boolean {
  return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\r(?!\n)/u.test(body) &&
    (charset !== 'us-ascii' || /^[\x00-\x7f]*$/.test(body)) &&
    Buffer.from(body, 'utf8').toString('utf8') === body;
}

function replacePlainBody(mime: PlainMime, body: string): string {
  if (!plainTextBody(body, mime.charset) || (mime.encoding === '7bit' && /[^\x00-\x7f]/.test(body))) {
    throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
  }
  const decoded = Buffer.from(body, 'utf8');
  let wire: Buffer;
  if (mime.encoding === 'base64') {
    wire = Buffer.from(decoded.toString('base64').match(/.{1,76}/g)?.join(mime.eol) ?? '', 'ascii');
  } else if (mime.encoding === 'quoted-printable') {
    // Encode non-ASCII and whitespace; encode newlines too, so the decoded
    // bytes remain exact even when the MIME's line endings differ from the body.
    const lines: string[] = [];
    let line = '';
    for (const byte of decoded) {
      const unit = byte >= 33 && byte <= 126 && byte !== 61
        ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
      if (line.length + unit.length > 75) {
        lines.push(line + '=');
        line = '';
      }
      line += unit;
    }
    lines.push(line);
    wire = Buffer.from(lines.join(mime.eol), 'ascii');
  } else {
    // RFC mail line limit. Do not fold user's text to stay under it.
    if (body.split(/\r?\n/).some((line) => Buffer.byteLength(line, 'utf8') > 998)) {
      throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
    }
    wire = decoded;
  }
  if (mime.head.length + wire.length > MAX_REVIEW_RAW) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
  return Buffer.concat([mime.head, wire]).toString('base64url');
}

function reviewDigest(id: string, messageId: string, threadId: string, raw?: string): string {
  return createHash('sha256').update(JSON.stringify([id, messageId, threadId, raw])).digest('hex');
}

export function assertGmailNotSent(dataDir: string, draftId: string): void {
  const previous = gmailSendJournal(dataDir, draftId).state();
  if (previous === 'sent') throw new HttpError(409, 'Draft already sent.', 'gmail_already_sent');
  if (previous) throw new HttpError(409, GMAIL_UNCONFIRMED, 'gmail_send_unconfirmed');
}

function gmailSendJournal(dataDir: string, draftId: string) {
  const dir = path.join(dataDir, 'gmail-send-receipts');
  const file = path.join(dir, createHash('sha256').update(draftId).digest('hex'));
  const flags = fs.constants;
  const syncDir = () => {
    const fd = fs.openSync(dir, flags.O_RDONLY | flags.O_NOFOLLOW);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  return {
    state(): 'sent' | 'pending' | null {
      try {
        const fd = fs.openSync(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
        try {
          const byte = Buffer.alloc(1);
          return fs.fstatSync(fd).size === 1 && fs.readSync(fd, byte, 0, 1, 0) === 1 && byte[0] === 83 ? 'sent' : 'pending';
        } finally { fs.closeSync(fd); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new HttpError(409, GMAIL_UNCONFIRMED, 'gmail_send_unconfirmed');
      }
    },
    reserve() {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid send journal');
        fs.chmodSync(dir, 0o700);
        // The empty file means pending. Exclusivity works across processes.
        const fd = fs.openSync(file, flags.O_CREAT | flags.O_EXCL | flags.O_WRONLY | flags.O_NOFOLLOW, 0o600);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        syncDir();
        // Make the journal directory entry itself durable on first use.
        const parent = fs.openSync(dataDir, flags.O_RDONLY);
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new HttpError(409, GMAIL_UNCONFIRMED, 'gmail_send_unconfirmed');
        }
        throw new HttpError(503, 'Cannot safely send. Open Gmail.', 'gmail_send_guard');
      }
    },
    sent() {
      const fd = fs.openSync(file, flags.O_WRONLY | flags.O_NOFOLLOW);
      try { fs.writeSync(fd, 'S'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    },
  };
}

function threadLink(threadId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(threadId)}`;
}

function draftLink(draftId: string): string {
  return `https://mail.google.com/mail/u/0/#drafts/${encodeURIComponent(draftId)}`;
}

function firstName(raw: string): string {
  const { name, email } = parseAddress(raw);
  const base = name && name !== email ? name : email;
  const clean = base.includes('@') ? base.split('@')[0]!.split('+')[0]!.replace(/[._-]+/g, ' ').trim() : base;
  const first = clean.split(/[\s,]+/).filter(Boolean)[0] ?? '';
  if (first.length === 0) return 'them';
  return `${first[0]!.toUpperCase()}${first.slice(1)}`;
}

function mapDraft(draft: GmailDraft, fallbackId: string): DraftMessage | null {
  const message = draft.message;
  if (!message) return null;
  const headers = headerMap(message.payload?.headers);
  const threadId = message.threadId ?? '';
  const receivedMs = Number(message.internalDate);
  const date = new Date(
    Number.isFinite(receivedMs) && receivedMs > 0 ? receivedMs : Date.parse(headers.date ?? ''),
  );
  const updatedAt = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  return {
    id: draft.id ?? fallbackId,
    messageId: message.id ?? '',
    threadId,
    to: headers.to ?? '',
    toName: firstName(headers.to ?? ''),
    ...(headers.cc ? { cc: headers.cc } : {}),
    ...(headers.bcc ? { bcc: headers.bcc } : {}),
    subject: headers.subject ?? '(no subject)',
    body: extractBody(message.payload),
    updatedAt,
    link: draftLink(draft.id ?? fallbackId),
  };
}

function sanitizeHeader(value: string): string {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function normalizeNewlines(value: string): string {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
}

function angleBrackets(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return trimmed;
  return `<${trimmed.replace(/[<>]/g, '')}>`;
}

function headerMap(headers: GmailHeader[] | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const header of headers ?? []) {
    if (typeof header.name !== 'string' || typeof header.value !== 'string') continue;
    map[header.name.toLowerCase()] = header.value;
  }
  return map;
}

function mapThread(thread: GmailThread, fallbackThreadId: string): EmailThread | null {
  const messages = thread.messages ?? [];
  if (messages.length === 0) return null;
  const latest = messages[messages.length - 1];
  const headers = headerMap(latest.payload?.headers);
  const from = parseAddress(headers.from ?? '');
  const receivedMs = Number(latest.internalDate);
  const parsed = Number.isFinite(receivedMs) && receivedMs > 0
    ? new Date(receivedMs)
    : new Date(headers.date ? Date.parse(headers.date) : Date.now());
  const receivedAt = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();

  return {
    threadId: thread.id ?? latest.threadId ?? fallbackThreadId,
    messageId: latest.id ?? '',
    from,
    to: headers.to ?? '',
    subject: headers.subject ?? '(no subject)',
    snippet: decodeEntities(latest.snippet ?? thread.snippet ?? '').trim(),
    body: stripQuotedHistory(extractBody(latest.payload)),
    receivedAt,
    link: threadLink(thread.id ?? fallbackThreadId),
  };
}

function parseAddress(value: string): { name: string; email: string } {
  const trimmed = value.trim();
  const match = /^(.*?)<([^>]+)>\s*$/.exec(trimmed);
  if (match) {
    const name = match[1].trim().replace(/^"(.*)"$/s, '$1').trim();
    const email = match[2].trim();
    return { name: name || email, email };
  }
  const email = trimmed.replace(/^"(.*)"$/s, '$1').trim();
  return { name: email, email };
}

function extractBody(payload: GmailMessage['payload']): string {
  if (!payload) return '';
  const plain: string[] = [];
  const html: string[] = [];
  collectParts(payload, plain, html);
  if (plain.length > 0) return plain.join('\n').trim();
  if (html.length > 0) return htmlToText(html.join('\n')).trim();
  return '';
}

function collectParts(part: GmailPart, plain: string[], html: string[]): void {
  const data = part.body?.data;
  if (typeof data === 'string' && data.length > 0) {
    if (part.mimeType === 'text/plain') plain.push(decodeBase64(data));
    else if (part.mimeType === 'text/html') html.push(decodeBase64(data));
  }
  for (const child of part.parts ?? []) collectParts(child, plain, html);
}

function decodeBase64(data: string): string {
  try {
    return Buffer.from(data, 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Remove the quoted previous conversation from a mail body. Keeps the reply
 * itself, drops "On ... wrote:" / "-----Original Message-----" tails and
 * leading ">" lines.
 */
export function stripQuotedHistory(text: string): string {
  let output = normalizeLf(text);
  const cutPatterns = [
    /^On .{4,400} wrote:\s*$/m,
    /^-{2,}\s*Original Message\s*-{2,}\s*$/im,
    /^From: .+\r?\nSent: .+/im,
    /^_{10,}\s*$/m,
  ];
  let cut = output.length;
  for (const pattern of cutPatterns) {
    const match = pattern.exec(output);
    if (match && match.index >= 0 && match.index < cut) cut = match.index;
  }
  output = output.slice(0, cut);
  output = output
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
  return output.replace(/\n{3,}/g, '\n\n').trim();
}

function htmlToText(html: string): string {
  const withoutHead = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  return decodeEntities(
    withoutHead
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  );
}

function normalizeLf(text: string): string {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const value = Number.parseInt(code, 10);
      return Number.isFinite(value) && value >= 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
      const value = Number.parseInt(code, 16);
      return Number.isFinite(value) && value >= 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : '';
    })
    .replace(/&([a-z]+);/gi, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match);
}
