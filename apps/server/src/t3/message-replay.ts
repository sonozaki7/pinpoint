import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SendResult, ThreadMessageResult } from '../../../../shared/contract.js';
import { messageFailure, type messageRequestIdentity } from '../core/thread-message.js';

export const MESSAGE_RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_RESULTS = 20_000;
const MAX_KEYS = 200_000;
const MAX_APPROVALS = 100_000;
const DB_NAME = 'receipts.sqlite';
const DB_FILES = [DB_NAME, `${DB_NAME}-wal`, `${DB_NAME}-shm`, `${DB_NAME}-journal`];
type Identity = ReturnType<typeof messageRequestIdentity>;

function protect(file: string, mode: number, directory = false): void {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new Error('Unsafe request record path');
  }
  if ((stat.mode & 0o777) !== mode) fs.chmodSync(file, mode);
}

function parseResult(raw: unknown, threadId: string, requiresPlacementProof = false): ThreadMessageResult {
  if (typeof raw !== 'string') throw new Error('Missing request result');
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') throw new Error('Invalid request result');
  const { placementChecked, ...r } = value as Partial<ThreadMessageResult> & { placementChecked?: true };
  const schemaKeys = new Set(['ok', 'threadId', 'delivered', 'mode', 'error', 'code']);
  if ((placementChecked !== undefined && placementChecked !== true) ||
      Object.keys(r).some((key) => !schemaKeys.has(key))) throw new Error('Invalid request result');
  if (r.threadId !== threadId || typeof r.ok !== 'boolean' ||
      (r.error !== undefined && (typeof r.error !== 'string' || r.error.length > 44)) ||
      (r.mode !== undefined && !['started','queued','steered'].includes(r.mode)) ||
      (r.delivered !== undefined && r.delivered !== 't3') ||
      (r.code !== undefined && !['changed','run_finished','not_allowed','unsupported','failed','send_unconfirmed'].includes(r.code))) {
    throw new Error('Invalid request result');
  }
  // Older reply/approve receipts inferred a mode from the request. Preserve
  // acceptance and duplicate protection, but not an unproven mode.
  if (requiresPlacementProof && !placementChecked) delete r.mode;
  if (!r.ok && r.error === "Delivery unknown. Don't resend.") {
    r.code = 'send_unconfirmed';
    r.error = 'Send unconfirmed. Check T3.';
  }
  return r as ThreadMessageResult;
}

export class MessageJournal {
  private constructor(private readonly db: DatabaseSync, private readonly directory: string) {}

  static async open(dataDir: string): Promise<MessageJournal> {
    // Reuse the steering DB: old exact receipts remain protected during an update.
    const directory = path.join(dataDir, 'steer-replays');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    protect(directory, 0o700, true);
    for (const file of DB_FILES) protect(path.join(directory, file), 0o600);
    const file = path.join(directory, DB_NAME);
    // SQLite inherits the main file's mode for side files. Create it privately
    // before SQLite is allowed to initialize it, and tighten older side files.
    fs.closeSync(fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600));
    protect(file, 0o600);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        PRAGMA busy_timeout = 200;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS steer_receipts (
          command_id TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_journal_metadata (
          name TEXT PRIMARY KEY NOT NULL, value INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_keys (
          key_hash TEXT PRIMARY KEY NOT NULL, fingerprint TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS message_results (
          key_hash TEXT PRIMARY KEY NOT NULL, result TEXT NOT NULL, expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS message_expiry ON message_results(expires_at);
        CREATE TABLE IF NOT EXISTS review_requests (
          key_hash TEXT PRIMARY KEY NOT NULL, envelope TEXT NOT NULL,
          fingerprint TEXT NOT NULL, content_hash TEXT NOT NULL, result TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS review_content (
          scope_hash TEXT PRIMARY KEY NOT NULL, key_hash TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS approved_versions (
          version_hash TEXT PRIMARY KEY NOT NULL, command_id TEXT NOT NULL
        );
      `);
      for (const side of DB_FILES) protect(path.join(directory, side), 0o600);
      return new MessageJournal(db, directory);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
    for (const file of DB_FILES) protect(path.join(this.directory, file), 0o600);
  }

  private reviewResult(raw: unknown, delivered: 't3' | 'notion'): SendResult {
    if (typeof raw !== 'string') throw new Error('Missing review result');
    const result = JSON.parse(raw) as SendResult | null;
    if (!result || typeof result.ok !== 'boolean' || result.delivered !== delivered) {
      throw new Error('Invalid review result');
    }
    return result;
  }

  findReview(key: string, envelope: string, delivered: 't3' | 'notion'): SendResult | undefined {
    const row = this.db.prepare('SELECT envelope, result FROM review_requests WHERE key_hash=?').get(key);
    if (!row) return undefined;
    if (row.envelope !== envelope) return {ok:false, delivered, code:'changed', error:'Request key already used.'};
    return this.reviewResult(row.result, delivered);
  }

  reviewScopeOwner(scope: string): string | undefined {
    const row = this.db.prepare('SELECT key_hash FROM review_content WHERE scope_hash=?').get(scope);
    if (!row) return undefined;
    if (typeof row.key_hash !== 'string') throw new Error('Invalid review scope record');
    return row.key_hash;
  }

  /** Only release the exact attempt whose rejection was checked. */
  releaseReviewScope(scope: string, owner: string): void {
    this.db.prepare('DELETE FROM review_content WHERE scope_hash=? AND key_hash=?').run(scope, owner);
  }

  /** Atomically reserve both the request and its provider-side action before sending. */
  claimReview(
    key: string, envelope: string, fingerprint: string, content: string, scope: string, unknown: SendResult, collisionResult?: SendResult,
  ): SendResult | undefined {
    const delivered = unknown.delivered;
    if (delivered !== 't3' && delivered !== 'notion') throw new Error('Invalid review provider');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.findReview(key, envelope, delivered);
      if (previous) {
        this.db.exec('COMMIT');
        return previous;
      }
      const limit = this.db.prepare('SELECT COUNT(*) AS n FROM review_requests').get()?.n;
      if (Number(limit) >= MAX_KEYS) throw new Error('Review records full');
      const same = this.db.prepare(`
        SELECT r.content_hash, r.result FROM review_content c
        LEFT JOIN review_requests r ON c.key_hash=r.key_hash WHERE c.scope_hash=?
      `).get(scope);
      let repeat: SendResult | undefined;
      if (same) {
        repeat = this.reviewResult(same.result, delivered);
        if (collisionResult) repeat = collisionResult;
        else if (repeat.ok && same.content_hash !== content) {
          repeat = {ok:false, delivered, code:'changed', error:'Review a new version first.'};
        }
      }
      this.db.prepare('INSERT INTO review_requests VALUES (?,?,?,?,?)')
        .run(key, envelope, fingerprint, content, JSON.stringify(repeat ?? unknown));
      if (!same) this.db.prepare('INSERT INTO review_content VALUES (?,?)').run(scope, key);
      this.db.exec('COMMIT');
      return repeat;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishReview(key: string, result: SendResult, release: boolean): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('UPDATE review_requests SET result=? WHERE key_hash=?')
        .run(JSON.stringify(result), key).changes) throw new Error('Missing review reservation');
      if (release) this.db.prepare('DELETE FROM review_content WHERE key_hash=?').run(key);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Return an existing result, or reserve the key durably before any T3 write. */
  claim(threadId: string, identity: Identity, intent: string, now: number): ThreadMessageResult | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const found = this.claimLocked(threadId, identity, intent, now);
      this.db.exec('COMMIT');
      return found;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private claimLocked(threadId: string, identity: Identity, intent: string, now: number): ThreadMessageResult | undefined {
    const failure = (code: 'failed' | 'changed', error: string) => messageFailure(threadId, code, error);
    this.db.prepare('DELETE FROM message_results WHERE expires_at <= ?').run(now);
    this.expireLegacy(now);
    const found = this.db.prepare(`
      SELECT k.fingerprint, r.result FROM message_keys k LEFT JOIN message_results r USING(key_hash)
      WHERE k.key_hash = ?
    `).get(identity.keyHash);
    if (found) {
      if (found.fingerprint !== identity.fingerprint) return failure('changed', 'Request key already used.');
      // Keep only a non-expiring hash tombstone after dropping the result so
      // an unexpected retry beyond the supported window still can't send.
      return found.result === null
        ? failure('failed', 'Result expired. Nothing was resent.')
        : parseResult(found.result, threadId, intent !== 'steer');
    }
    const legacy = intent === 'steer' ? this.db.prepare(
      'SELECT fingerprint, result FROM steer_receipts WHERE command_id = ?',
    ).get(identity.legacyCommandId) : undefined;
    if (legacy && legacy.fingerprint !== identity.legacyFingerprint) return failure('changed', 'Request key already used.');
    const previous = legacy ? (legacy.result === ''
      ? failure('failed', 'Result expired. Nothing was resent.')
      : parseResult(legacy.result, threadId)) : undefined;
    if (this.count('message_keys') >= MAX_KEYS || this.count('message_results') >= MAX_RESULTS) {
      return failure('failed', 'Request records full. Nothing sent.');
    }
    this.db.prepare('INSERT INTO message_keys VALUES (?, ?)').run(identity.keyHash, identity.fingerprint);
    const unknown = messageFailure(threadId, 'send_unconfirmed', 'Send unconfirmed. Check T3.');
    if (legacy?.result !== '') {
      this.db.prepare('INSERT INTO message_results VALUES (?, ?, ?)').run(
        identity.keyHash, JSON.stringify(previous ?? unknown), now + MESSAGE_RECEIPT_TTL_MS,
      );
    }
    if (legacy) this.db.prepare('DELETE FROM steer_receipts WHERE command_id = ?').run(identity.legacyCommandId);
    return previous;
  }

  private expireLegacy(now: number): void {
    // The old store had no timestamps. Give its records a full window from
    // the first upgraded use, then retain only their existing hashes.
    const cutoff = this.db.prepare("SELECT value FROM message_journal_metadata WHERE name='legacy-expiry'").get()?.value;
    if (typeof cutoff === 'number') {
      if (cutoff > 0 && now >= cutoff) {
        this.db.exec("UPDATE steer_receipts SET result = ''; UPDATE message_journal_metadata SET value=0 WHERE name='legacy-expiry'");
      }
      return;
    }
    this.db.prepare(`INSERT INTO message_journal_metadata VALUES ('legacy-expiry', ?)`)
      .run(now + MESSAGE_RECEIPT_TTL_MS);
  }

  save(identity: Identity, result: ThreadMessageResult): void {
    if (!this.db.prepare('UPDATE message_results SET result = ? WHERE key_hash = ?')
      .run(JSON.stringify({...result, placementChecked: true}), identity.keyHash).changes) throw new Error('Request record missing');
  }

  hasApproval(threadId: string, version: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM approved_versions WHERE version_hash = ?')
      .get(this.approvalKey(threadId, version)));
  }

  claimApproval(threadId: string, version: string, commandId: string): 'claimed' | 'used' | 'full' {
    const key = this.approvalKey(threadId, version);
    const inserted = this.db.prepare(`
      INSERT INTO approved_versions
      SELECT ?, ? WHERE (SELECT COUNT(*) FROM approved_versions) < ?
      ON CONFLICT(version_hash) DO NOTHING
    `).run(key, commandId, MAX_APPROVALS);
    if (inserted.changes) return 'claimed';
    return this.db.prepare('SELECT 1 FROM approved_versions WHERE version_hash = ?').get(key) ? 'used' : 'full';
  }

  releaseApproval(threadId: string, version: string, commandId: string): void {
    this.db.prepare('DELETE FROM approved_versions WHERE version_hash = ? AND command_id = ?')
      .run(this.approvalKey(threadId, version), commandId);
  }

  private approvalKey(threadId: string, version: string): string {
    return createHash('sha256').update(JSON.stringify([threadId, version])).digest('hex');
  }

  private count(table: 'message_keys' | 'message_results'): number {
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count);
  }
}
