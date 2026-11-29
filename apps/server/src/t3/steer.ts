import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ThreadMessageResult } from '../../../../shared/contract.js';
import type { ThreadProjection } from './index.js';

export interface SteerReceiptKey {
  threadId: string;
  commandId: string;
  messageId: string;
  providerTurnId: string;
}

export type SteerReceiptReader = (key: SteerReceiptKey) => Promise<string | undefined>;

/**
 * T3's HTTP projection exposes the recorded turn and input intent, but for
 * Codex it initially marks the item complete before calling turn/steer.
 * On the local desk, also check the receipt T3 writes after that call returns.
 * Read-only, one indexed effect ID, scoped to a message this desk just sent;
 * never query T3's logs or use a local database to confirm a remote server.
 */
export function localSteerReceiptReader(origin: string): SteerReceiptReader {
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname);
  return async ({ threadId, commandId, messageId, providerTurnId }) => {
    if (!local) return undefined;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(homedir(), '.t3', 'userdata', 'statev2.sqlite'), { readOnly: true });
      try {
        const row = db.prepare(`
          SELECT completed_at FROM orchestration_v2_effect_outbox
          WHERE effect_id = ? AND command_id = ? AND thread_id = ?
            AND effect_type = 'provider-turn.steer' AND status = 'succeeded'
            AND json_extract(payload_json, '$.messageId') = ?
            AND json_extract(payload_json, '$.providerTurnId') = ?
        `).get(`effect:${commandId}:provider-turn.steer:${providerTurnId}`, commandId, threadId, messageId, providerTurnId);
        return typeof row?.completed_at === 'string' ? row.completed_at : undefined;
      } finally {
        db.close();
      }
    } catch {
      // A different T3 installation, a locked/missing DB or an older schema
      // leave provider delivery unconfirmed. They never cause a resend.
      return undefined;
    }
  };
}

/** A persisted local rejection proves the command did not commit. No row never proves that. */
export async function localCommandOutcome(
  origin: string, threadId: string, commandId: string, commandType = 'message.dispatch',
): Promise<'accepted' | 'rejected' | undefined> {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) return undefined;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(homedir(), '.t3', 'userdata', 'statev2.sqlite'), { readOnly: true });
    try {
      const row = db.prepare(`
        SELECT status FROM orchestration_v2_command_receipts
        WHERE command_id = ? AND thread_id = ? AND command_type = ?
      `).get(commandId, threadId, commandType);
      return row?.status === 'accepted' || row?.status === 'rejected' ? row.status : undefined;
    } finally {
      db.close();
    }
  } catch { return undefined; }
}

export interface ObservedMessage {
  accepted: boolean;
  mode?: ThreadMessageResult['mode'];
}

export function observeMessage(
  projection: ThreadProjection,
  messageId: string,
  targetRunId: string | undefined,
  target: { providerTurnId: string; attemptId: string; driver?: string } | undefined,
  receiptAt: string | undefined,
): ObservedMessage {
  const message = projection.messages?.find((entry) => entry.id === messageId && entry.role === 'user');
  if (!message) return { accepted: false };
  const run = projection.runs?.find((candidate) => candidate.id === message.runId);
  if (!run) return { accepted: true };
  const item = (projection.turnItems ?? [])
    .map((entry) => 'item' in entry ? entry.item : entry)
    .find((entry) => entry.type === 'user_message' && entry.messageId === messageId && entry.runId === run.id);

  if (run.id !== targetRunId) {
    if (run.userMessageId === messageId) {
      if (run.status === 'queued' || item?.inputIntent === 'queued_turn') {
        return { accepted: true, mode: 'queued' };
      }
      if (item?.inputIntent === 'turn_start' && (run.startedAt ||
          ['starting', 'running', 'waiting', 'completed'].includes(run.status))) {
        return { accepted: true, mode: 'started' };
      }
    }
    return { accepted: true };
  }

  // T3 can move the same message to a new run if the live delivery loses a
  // race. A runId alone, or even the optimistic completed item, isn't proof.
  if (!target || !receiptAt || !item || item.inputIntent !== 'steer' ||
      item.providerTurnId !== target.providerTurnId || item.status !== 'completed') return { accepted: true };
  const providerTurn = projection.providerTurns?.find((turn) => turn.id === target.providerTurnId);
  if (providerTurn?.runAttemptId !== target.attemptId) return { accepted: true };
  // Some T3 versions swallow a failed follow-up to a now-disabled provider.
  // A receipt after that turn ended cannot establish live delivery.
  if (providerTurn.completedAt && Date.parse(receiptAt) > Date.parse(providerTurn.completedAt)) {
    return { accepted: true };
  }
  // Claude marks input pending while it is in the SDK queue, and updates
  // completedAt only after its prompt echo/start. Require that acknowledgement.
  if (target.driver === 'claude' && (!item.completedAt || !item.startedAt ||
      Date.parse(item.completedAt) <= Date.parse(item.startedAt))) return { accepted: true };
  return { accepted: true, mode: 'steered' };
}
