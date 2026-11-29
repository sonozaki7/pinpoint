/**
 * Pinpoint's T3 Code client.
 *
 * Reads use the environment HTTP API (`GET /api/orchestration/shell` and
 * `GET /api/orchestration/threads/:id`). Writes use the same WebSocket RPC the
 * T3 web app uses (`POST /api/auth/websocket-ticket` then a JSON RPC frame on
 * `/ws`). `sendMessage` keeps a CLI fallback (`t3 thread send <id> -`) for the
 * case where the socket cannot be reached. Local steer confirmation also reads
 * the exact provider receipt from T3's database, without modifying it.
 *
 * Findings and payload shapes: docs/t3-api-notes.md.
 *
 * Never log, print or return the bearer token or the WebSocket ticket.
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

// --- Contract (SPEC §6; owned by src/core/types.ts) -----------------------

import type {AgentStatus, SendResult, TaskResult, ThreadAttention, ThreadLive, ThreadMessageInput, ThreadMessageResult} from '../../../../shared/contract.js';
import type {AgentUpdate, AttentionSource, AttentionThread, SendOptions, T3Client} from '../core/types.js';

import {configureDeskRedaction, containsPrivateText, redactDisplayText, redactSourceText} from '../core/redact.js';
import {sourceVersion} from '../core/source-version.js';
import {messageFailure, messageRequestIdentity, validRequestKey} from '../core/thread-message.js';
import {makeGlance, oneLine, stripInlineMarkdown} from '../core/text.js';
import {MessageJournal} from './message-replay.js';
import { HttpError, ReviewNotSentError } from '../core/errors.js';
import { reviewChanged, reviewDispatch } from '../core/review-binding.js';
import {localCommandOutcome, localSteerReceiptReader, observeMessage, type SteerReceiptReader} from './steer.js';

export type {AttentionSource, AttentionThread, ThreadAttention, T3Client};

/** Local aliases kept for callers that talk about a "source" inside the T3 client. */
export type T3Source = AttentionSource;
export type T3Question = NonNullable<AttentionSource['question']>['questions'][number];

// --- Errors ---------------------------------------------------------------

export type T3ErrorCode = 'unreachable' | 'unauthorized' | 'response' | 'not_found' | 'send_failed';

export class T3ClientError extends Error {
  constructor(
    readonly code: T3ErrorCode,
    message: string,
    readonly mayHaveDispatched = false,
  ) {
    super(message);
    this.name = 'T3ClientError';
  }
}

class MessagePreflightError extends Error {
  constructor(readonly code: NonNullable<ThreadMessageResult['code']>, message: string) {
    super(message);
  }
}

// --- Raw shapes we read (only the fields the client uses) ------------------

export interface ShellLatestVisibleMessage {
  id: string;
  role: string;
  text: string;
  updatedAt: string;
}

export interface ShellThread {
  id: string;
  projectId: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  deletedAt: string | null;
  settledAt: string | null;
  settledOverride?: 'settled' | 'active' | null;
  snoozedUntil?: string | null;
  activeRunId?: string | null;
  activityRunStartedAt?: string | null;
  activityRunStatus?: string | null;
  latestRunStartedAt?: string | null;
  latestRunId?: string | null;
  latestRunStopRequested?: boolean;
  pendingRuntimeRequest?: {id: string; kind: string; blocking?: boolean} | null;
  hasActionableProposedPlan?: boolean;
  parentThreadId?: string | null;
  relationshipToParent?: 'fork' | 'subagent' | null;
  sideChat?: boolean;
  forkedFrom?: unknown;
  latestVisibleMessage?: ShellLatestVisibleMessage | null;
  latestUserAuthoredMessageAt?: string | null;
  latestUserMessageAt?: string | null;
  lineage?: {
    parentThreadId: string | null;
    relationshipToParent: 'fork' | 'subagent' | null;
    sideChat?: boolean;
  } | null;
}

export interface ShellProject {
  id: string;
  title: string;
  workspaceRoot?: string;
}

export interface ShellSnapshot {
  threads: ShellThread[];
  projects?: ShellProject[];
  archivedThreads?: unknown;
}

interface ProjectedItem {
  position: number;
  visibility: string;
  sourceThreadId?: string;
  item: {
    id: string;
    type: string;
    role?: string;
    text?: string;
    runId?: string | null;
    phase?: 'commentary' | 'partial_answer' | 'final_answer';
    messageId?: string;
    providerTurnId?: string | null;
    inputIntent?: string;
    status?: string;
    startedAt?: string | null;
    completedAt?: string | null;
    updatedAt?: string;
    createdAt?: string;
    streaming?: boolean;
    requestId?: string;
    questions?: RawQuestion[];
    markdown?: string;
    planId?: string;
  };
}

interface RawQuestion {
  id: string;
  header?: string;
  question: string;
  options?: {label: string; description?: string; value?: string}[];
  multiSelect?: boolean;
}

interface RawPlan {
  id: string;
  kind: 'proposed_plan' | 'todo_list';
  status: 'draft' | 'active' | 'completed' | 'superseded';
  markdown?: string;
  runId?: string | null;
}

interface RawMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  runId?: string | null;
  text: string;
  streaming?: boolean;
  updatedAt?: string;
  createdAt?: string;
}

interface RawRuntimeRequest {
  id: string;
  kind: string;
  status: 'pending' | 'resolved' | 'expired' | 'cancelled';
  createdAt?: string;
  unresolvedAt?: string | null;
}

export interface ThreadProjection {
  thread: {
    id: string; title?: string; projectId?: string; interactionMode?: 'default' | 'plan';
    parentThreadId?: string | null; forkedFrom?: unknown; lineage?: ShellThread['lineage'];
    relationshipToParent?: ShellThread['relationshipToParent']; sideChat?: boolean;
    archivedAt?: string | null; deletedAt?: string | null;
  };
  runs?: {
    id: string; status: string; ordinal?: number; activeAttemptId?: string; providerThreadId?: string;
    userMessageId?: string; modelSelection?: unknown; startedAt?: string | null;
  }[];
  providerTurns?: {id?: string; runAttemptId: string; status: string; completedAt?: string | null}[];
  providerThreads?: {id: string; providerSessionId?: string | null}[];
  providerSessions?: {id: string; driver?: string; capabilities?: {turns?: {supportsActiveSteering?: boolean}}}[];
  visibleTurnItems?: ProjectedItem[];
  updatedAt?: string;
  messages?: RawMessage[];
  plans?: RawPlan[];
  turnItems?: ProjectedItem['item'][] | ProjectedItem[];
  runtimeRequests?: RawRuntimeRequest[];
}

export interface TranscriptItem {
  position: number;
  visibility: string;
  item: {
    id: string;
    type: string;
    role?: string;
    text?: string;
    updatedAt?: string;
    createdAt?: string;
  };
}

// --- Attention rules (SPEC §6) --------------------------------------------

const REPORT_STATUSES = new Set(['idle', 'completed']);
const ATTENTION_PRIORITY: Record<ThreadAttention, number> = {
  question: 0,
  plan: 1,
  failed: 2,
  report: 3,
};

function parseTime(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSettled(thread: ShellThread): boolean {
  if (thread.settledOverride === 'active') return false;
  if (thread.settledOverride === 'settled') return true;
  return thread.settledAt !== null && thread.settledAt !== undefined;
}

function isSnoozed(thread: ShellThread, nowMs: number): boolean {
  const until = parseTime(thread.snoozedUntil);
  return until !== null && until > nowMs;
}

function isTopLevel(thread: Pick<ShellThread,
  'lineage' | 'parentThreadId' | 'relationshipToParent' | 'sideChat' | 'forkedFrom'>): boolean {
  return thread.parentThreadId == null && thread.relationshipToParent == null &&
    thread.sideChat !== true && thread.forkedFrom == null &&
    thread.lineage?.parentThreadId == null && thread.lineage?.relationshipToParent == null &&
    thread.lineage?.sideChat !== true;
}

/** A thread qualifies only if it is not archived, deleted, settled, snoozed, or a subagent child. */
export function isAttentionEligible(thread: ShellThread, nowMs: number): boolean {
  const archived = thread.archivedAt !== null && thread.archivedAt !== undefined;
  const deleted = thread.deletedAt !== null && thread.deletedAt !== undefined;
  return !archived && !deleted && !isSettled(thread) && !isSnoozed(thread, nowMs) && isTopLevel(thread);
}

/**
 * Kind of attention for one eligible thread, or null.
 *
 * `latest` is the latest visible conversation message. The shell usually leaves
 * `latestVisibleMessage` null (see docs/t3-api-notes.md), so callers pass the
 * newest user/assistant message from the transcript instead.
 */
export function attentionKind(
  thread: ShellThread,
  latest: ShellLatestVisibleMessage | null,
  nowMs: number,
): ThreadAttention | null {
  if (!isAttentionEligible(thread, nowMs)) return null;
  if (thread.pendingRuntimeRequest?.kind === 'user_input') return 'question';
  if (thread.hasActionableProposedPlan === true) return 'plan';
  if (thread.status === 'failed') return 'failed';
  if (!REPORT_STATUSES.has(thread.status)) return null;
  if (latest === null || latest.role !== 'assistant') return null;
  const assistantAt = parseTime(latest.updatedAt);
  if (assistantAt === null) return null;
  const userAt = parseTime(thread.latestUserAuthoredMessageAt);
  if (userAt !== null && assistantAt <= userAt) return null;
  return 'report';
}

/** Latest visible user/assistant message in a transcript, or null. */
export function latestVisibleFromTranscript(
  items: readonly TranscriptItem[],
): ShellLatestVisibleMessage | null {
  let best: {position: number; message: ShellLatestVisibleMessage} | null = null;
  for (const entry of items) {
    if (entry.item.type !== 'user_message' && entry.item.type !== 'assistant_message') continue;
    if (entry.visibility !== 'local') continue;
    const role = entry.item.type === 'user_message' ? 'user' : 'assistant';
    const text = typeof entry.item.text === 'string' ? entry.item.text : '';
    const updatedAt = entry.item.updatedAt ?? entry.item.createdAt ?? '';
    if (parseTime(updatedAt) === null) continue;
    if (best === null || entry.position >= best.position) {
      best = {
        position: entry.position,
        message: {id: entry.item.id, role, text, updatedAt},
      };
    }
  }
  return best?.message ?? null;
}

/**
 * Build attention rows from a shell snapshot plus already-resolved latest
 * messages (threadId → message). Threads with no resolved message and no shell
 * `latestVisibleMessage` are checked again by the caller with transcript data.
 */
export function attentionFromSnapshot(
  snapshot: ShellSnapshot,
  latestByThread: ReadonlyMap<string, ShellLatestVisibleMessage | null>,
  nowMs: number,
): {rows: AttentionThread[]; needsTranscript: ShellThread[]} {
  const projects = new Map<string, ShellProject>();
  for (const project of snapshot.projects ?? []) projects.set(project.id, project);

  const rows: AttentionThread[] = [];
  const needsTranscript: ShellThread[] = [];
  const seen = new Set<string>();

  for (const thread of snapshot.threads ?? []) {
    if (typeof thread.id !== 'string' || seen.has(thread.id)) continue;
    seen.add(thread.id);
    if (!isAttentionEligible(thread, nowMs)) continue;

    const shellLatest = normalizeLatest(thread.latestVisibleMessage);
    const latest = shellLatest ?? latestByThread.get(thread.id) ?? null;
    if (isWorkingThread(thread)) {
      rows.push({
        ...toAttentionRow(thread, 'report', projects),
        kind: 'working',
        runId: thread.activeRunId ?? undefined,
        startedAt: runStart(thread),
        hasOutput: thread.latestVisibleMessage?.role === 'assistant' || thread.hasActionableProposedPlan === true,
      });
      continue;
    }
    const kind = attentionKind(thread, latest, nowMs);
    if (kind === null) {
      // A plain reply needs the transcript when the shell hides the message.
      if (REPORT_STATUSES.has(thread.status) && shellLatest === null) {
        needsTranscript.push(thread);
      }
      continue;
    }
    rows.push(toAttentionRow(thread, kind, projects));
  }
  return {rows, needsTranscript};
}

function normalizeLatest(raw: ShellLatestVisibleMessage | null | undefined): ShellLatestVisibleMessage | null {
  if (!raw || typeof raw.role !== 'string' || typeof raw.updatedAt !== 'string') return null;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    role: raw.role,
    text: typeof raw.text === 'string' ? raw.text : '',
    updatedAt: raw.updatedAt,
  };
}

function toAttentionRow(
  thread: ShellThread,
  kind: ThreadAttention,
  projects: ReadonlyMap<string, ShellProject>,
): AttentionThread {
  const project = projects.get(thread.projectId);
  return {
    threadId: thread.id,
    title: thread.title || 'Untitled thread',
    project: project?.title || project?.workspaceRoot?.split('/').filter(Boolean).at(-1) || 'Unknown project',
    attention: kind,
    updatedAt: thread.updatedAt,
  };
}

export function sortAttention(rows: AttentionThread[]): AttentionThread[] {
  return [...rows].sort((a, b) => {
    const work = Number(a.kind === 'working') - Number(b.kind === 'working');
    if (work !== 0) return work;
    const priority = ATTENTION_PRIORITY[a.attention] - ATTENTION_PRIORITY[b.attention];
    if (priority !== 0) return priority;
    return (parseTime(b.updatedAt) ?? 0) - (parseTime(a.updatedAt) ?? 0);
  });
}

// --- Source extraction ----------------------------------------------------

function turnItemBody(item: ProjectedItem | ProjectedItem['item']): ProjectedItem['item'] {
  if ('item' in item && item.item !== null && typeof item.item === 'object') {
    return item.item;
  }
  return item as ProjectedItem['item'];
}

function findPendingUserInput(projection: ThreadProjection): RawRuntimeRequest | null {
  const pending = (projection.runtimeRequests ?? []).filter(
    (request) => request.kind === 'user_input' && request.status === 'pending',
  );
  return pending.at(-1) ?? null;
}

function questionsForRequest(projection: ThreadProjection, requestId: string): RawQuestion[] {
  const items = (projection.turnItems ?? []).map(turnItemBody);
  const matching = items.filter(
    (item) => item.type === 'user_input_request' && item.requestId === requestId,
  );
  const last = matching.at(-1);
  return Array.isArray(last?.questions) ? last.questions : [];
}

function toQuestions(raw: readonly RawQuestion[]): T3Question[] {
  return raw.map((question) => ({
    id: question.id,
    question: question.question,
    options: (question.options ?? []).map((option) => option.label),
  }));
}

/** Source for the review deck: a pending question, an active proposed plan, or the latest reply. */
export function sourceFromProjection(projection: ThreadProjection): T3Source {
  const pending = findPendingUserInput(projection);
  if (pending !== null) {
    const rawQuestions = questionsForRequest(projection, pending.id);
    if (rawQuestions.length > 0) {
      const questions = toQuestions(rawQuestions);
      return {
        sourceMessageId: `${pending.id}`,
        text: questions.map((question) => question.question).join('\n\n'),
        kind: 'question',
        question: {requestId: pending.id, version: sourceVersion(pending.id, JSON.stringify(rawQuestions)), questions},
      };
    }
  }

  const visible = projection.visibleTurnItems ?? [];
  const assistantEntries = new Map(
    visible.filter((entry) => entry.item.type === 'assistant_message' && entry.item.messageId)
      .map((entry) => [entry.item.messageId, entry]),
  );
  const isAnswer = (item: ProjectedItem['item']) =>
    item.type === 'assistant_message' && item.streaming !== true &&
    (item.phase === undefined || item.phase === 'final_answer');

  const assistant = (projection.messages ?? []).findLast((message) => {
    if (message.role !== 'assistant' || message.streaming || !message.text.trim()) return false;
    const entry = assistantEntries.get(message.id);
    return !entry || (entry.visibility === 'local' && isAnswer(entry.item));
  });
  // Look at the newest proposed plan before filtering by status. T3 can keep
  // an old plan active after a newer proposal has already been implemented.
  const plan = (projection.plans ?? []).findLast((artifact) => artifact.kind === 'proposed_plan');
  const runOrder = (id?: string | null) => id == null
    ? undefined : projection.runs?.find((run) => run.id === id)?.ordinal;
  const assistantRun = runOrder(assistant?.runId);
  const planRun = runOrder(plan?.runId);
  if (plan?.status === 'active' && plan.markdown?.trim() &&
      (assistantRun === undefined || planRun === undefined || assistantRun <= planRun)) {
    return {sourceMessageId: plan.id, text: plan.markdown, kind: 'plan'};
  }
  if (assistant) {
    return {sourceMessageId: assistant.id, text: assistant.text, kind: 'reply'};
  }

  const turnItems = projection.visibleTurnItems
    ? visible.filter((entry) => entry.visibility === 'local').map(turnItemBody)
    : (projection.turnItems ?? []).map(turnItemBody);
  const assistantItem = turnItems.findLast(
    (item) => isAnswer(item) && typeof item.text === 'string' && item.text.trim().length > 0,
  );
  if (assistantItem) {
    return {sourceMessageId: assistantItem.messageId ?? assistantItem.id, text: assistantItem.text!, kind: 'reply'};
  }

  throw new T3ClientError('not_found', 'This thread has no message to review yet.');
}

/**
 * Map drawer answers to provider answers: a label that matches a listed option
 * becomes that option's value (T3 stores option values, not labels).
 */
export function normalizeAnswers(
  questions: readonly RawQuestion[],
  answers: Record<string, string>,
): Record<string, string> {
  const byId = new Map(questions.map((question) => [question.id, question]));
  const normalized: Record<string, string> = {};
  for (const [questionId, answer] of Object.entries(answers)) {
    if (typeof answer !== 'string') continue;
    const question = byId.get(questionId);
    const match = question?.options?.find(
      (option) => option.value === answer || option.label === answer,
    );
    normalized[questionId] = match?.value ?? match?.label ?? answer;
  }
  return normalized;
}

// --- Transport ------------------------------------------------------------

const ORCHESTRATION_PROTOCOL = '2';
const DEFAULT_URL = 'http://127.0.0.1:3773';
const DEFAULT_TIMEOUT_MS = 15_000;
const SHELL_CACHE_MS = 450;
const LIVE_CACHE_MS = 1_500;
const TRANSCRIPT_CACHE_MS = 30_000;
const STEER_CONFIRM_MS = 3_000;
const STEER_POLL_MS = 225;

export interface T3ClientConfig {
  /** Override the T3 origin (defaults to env.T3_URL or http://127.0.0.1:3773). */
  url?: string;
  /** Override the bearer token (defaults to env.T3_TOKEN). */
  token?: string;
  timeoutMs?: number;
  /** Path to the t3 CLI used by the send fallback. */
  cliPath?: string;
  /** Set false in tests to keep sends from spawning a process. */
  cliFallback?: boolean;
  /**
   * Privacy allowlist (project ids or exact titles). Defaults to T3_PROJECTS /
   * env.t3Projects. Required: the client refuses to exist without it.
   */
  projects?: string[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Test hooks for the provider receipt and a shorter confirmation budget. */
  steerReceipt?: SteerReceiptReader;
  steerConfirmationMs?: number;
  commandOutcome?: (threadId: string, commandId: string, commandType?: string) => Promise<'accepted' | 'rejected' | undefined>;
  /** Test hook: capture protocol commands without a real socket. */
  dispatchImpl?: (payload: Record<string, unknown>) => Promise<void>;
}

interface CachedTranscript {
  threadUpdatedAt: string;
  latest: ShellLatestVisibleMessage | null;
  at: number;
}

function firstEnv(env: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** Read a project allowlist from either a comma-separated string or a string array. */
function firstProjectList(env: Record<string, unknown>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = env[key];
    const entries = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : typeof value === 'string'
        ? value.split(',')
        : [];
    const cleaned = entries.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    if (cleaned.length > 0) return cleaned;
  }
  return [];
}

interface ResolvedProjects {
  /** Project ids the allowlist names, matched by id or exact title. */
  ids: Set<string>;
  /** Allowlist entries that matched no project in the snapshot. */
  unmatched: string[];
}

/** Match allowlist entries (project ids or exact titles, case-insensitive for titles). */
export function resolveProjectAllowlist(
  snapshot: Pick<ShellSnapshot, 'projects'>,
  allowed: readonly string[],
): ResolvedProjects {
  const ids = new Set<string>();
  const unmatched: string[] = [];
  const projects = snapshot.projects ?? [];
  for (const entry of allowed) {
    const wanted = entry.trim();
    if (wanted.length === 0) continue;
    const lower = wanted.toLocaleLowerCase();
    const matches = projects.filter(
      (project) => project.id === wanted || project.title?.trim().toLocaleLowerCase() === lower,
    );
    if (matches.length === 0) {
      unmatched.push(wanted);
      continue;
    }
    for (const project of matches) ids.add(project.id);
  }
  return {ids, unmatched};
}


// --- Glance status, activity and hand-off (read-only helpers) ---------------

/** Used only when the project has no default model and PINPOINT_TASK_PROVIDER/MODEL are unset. */
const TASK_FALLBACK_PROVIDER = 'codex';
const TASK_FALLBACK_MODEL = 'gpt-6-luna';
const WORKING_STATUSES = new Set(['running', 'preparing', 'queued', 'starting', 'in_progress', 'working']);
const PLAN_IMPLEMENT_PREFIX = 'PLEASE IMPLEMENT THIS PLAN:\n';

function runStart(thread: ShellThread): string | undefined {
  return thread.activityRunStartedAt ??
    (thread.latestRunId === thread.activeRunId ? thread.latestRunStartedAt ?? undefined : undefined);
}

function isWorkingThread(thread: ShellThread): boolean {
  return thread.pendingRuntimeRequest == null && WORKING_STATUSES.has(thread.status);
}
const DONE_STATUSES = new Set(['idle', 'completed']);
const ACTIVITY_THREADS = 12;

function startOfLocalDay(nowMs: number): number {
  const day = new Date(nowMs);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function isOpenThread(thread: ShellThread): boolean {
  return thread.archivedAt == null && thread.deletedAt == null && isTopLevel(thread);
}

/**
 * Agents running and agents done today, from thread states alone. Settled
 * threads count as done when they were settled today. Needs-you comes from the
 * inbox, not from here.
 */
export function statusFromSnapshot(
  threads: readonly ShellThread[],
  nowMs: number,
): Pick<AgentStatus, 'working' | 'doneToday'> {
  const midnight = startOfLocalDay(nowMs);
  let working = 0;
  let doneToday = 0;
  for (const thread of threads) {
    if (!isOpenThread(thread)) continue;
    const waiting =
      thread.pendingRuntimeRequest != null || thread.hasActionableProposedPlan === true;
    if (isWorkingThread(thread) && !isSettled(thread)) {
      working += 1;
      continue;
    }
    if (waiting) continue;
    const settledAt = parseTime(thread.settledAt);
    const updatedAt = parseTime(thread.updatedAt);
    if (isSettled(thread) ? (settledAt ?? updatedAt ?? 0) >= midnight : DONE_STATUSES.has(thread.status) && (updatedAt ?? 0) >= midnight) {
      doneToday += 1;
    }
  }
  return {working, doneToday};
}

/** Only a readable JSON launch receipt proves which new thread was created. */
export function parseStartedThread(output: string): {threadId?: string; agent?: string; projectId?: string} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const thread = record.thread && typeof record.thread === 'object' ? record.thread as Record<string, unknown> : undefined;
  const selection = record.modelSelection ?? thread?.modelSelection;
  const instanceId = selection && typeof selection === 'object' ? (selection as Record<string, unknown>).instanceId : undefined;
  const threadId = record.threadId ?? thread?.id ?? thread?.threadId;
  if (typeof threadId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._%~-]{0,511}$/.test(threadId) ||
      record.ok === false || (record.projectId !== undefined && typeof record.projectId !== 'string')) return {};
  const agent = record.provider ?? record.providerName ?? instanceId;
  return {
    threadId,
    ...(typeof record.projectId === 'string' ? {projectId:record.projectId} : {}),
    ...(typeof agent === 'string' ? {agent} : {}),
  };
}

function agentLabel(provider: string | undefined): 'Codex' | 'Claude' | 'Agent' {
  if (provider && /codex|openai/i.test(provider)) return 'Codex';
  if (provider && /claude|anthropic/i.test(provider)) return 'Claude';
  return 'Agent';
}

type TaskStartResult = TaskResult & {code?: string};
type TaskStartRecord = SendResult & Pick<TaskResult, 'threadId' | 'agent'>;
const TASK_START_UNCONFIRMED: TaskStartRecord = {
  ok:false, delivered:'t3', code:'send_unconfirmed', error:'Send unconfirmed. Check T3.',
};

/**
 * Create a client from environment variables.
 *
 * Accepts both the process environment (`T3_URL`, `T3_TOKEN`) and the core's
 * typed `Env` object (`t3Url`, `t3Token`), so `loadT3Client` can pass either.
 */
export function createT3Client(
  env: Record<string, unknown> = process.env,
  config: T3ClientConfig = {},
): T3Client {
  const rawUrl =
    config.url ?? firstEnv(env, 'T3_URL', 'T3_BASE_URL', 't3Url') ?? DEFAULT_URL;
  let origin: string;
  try {
    origin = new URL(rawUrl).origin;
  } catch {
    throw new T3ClientError('response', 'T3_URL is not a valid URL.');
  }
  const token = config.token ?? firstEnv(env, 'T3_TOKEN', 't3Token');
  if (token === undefined) {
    throw new T3ClientError('unauthorized', 'T3_TOKEN is not set. Mint one with `t3 auth session issue`.');
  }
  const projectAllowlist = config.projects ?? firstProjectList(env, 'T3_PROJECTS', 't3Projects');
  if (projectAllowlist.length === 0) {
    throw new T3ClientError(
      'unauthorized',
      'T3_PROJECTS is empty. Refusing to read T3 threads without a project allowlist.',
    );
  }

  const configuredTimeout = Number(firstEnv(env, 'T3_TIMEOUT_MS'));
  const timeoutMs =
    config.timeoutMs ??
    (Number.isFinite(configuredTimeout) && configuredTimeout >= 1_000
      ? configuredTimeout
      : DEFAULT_TIMEOUT_MS);
  const doFetch = config.fetchImpl ?? fetch;
  const now = config.now ?? Date.now;
  const cliPath = config.cliPath ?? firstEnv(env, 'T3_CLI') ?? join(homedir(), '.t3', 'bin', 't3');
  const cliFallback = config.cliFallback ?? true;

  const refreshSecrets = configureDeskRedaction({...env, T3_TOKEN: token});
  let shellCache: {at: number; snapshot: ShellSnapshot} | null = null;
  let shellFetch = 0;
  let shellApplied = 0;
  let shellPending: Promise<ShellSnapshot> | null = null;
  const transcriptCache = new Map<string, CachedTranscript>();
  let warnedUnmatched = false;
  const pendingMessages = new Map<string, {fingerprint: string; result: Promise<ThreadMessageResult>}>();
  const replayDir = firstEnv(env, 'dataDir', 'PINPOINT_DATA_DIR');
  const readSteerReceipt = config.steerReceipt ?? localSteerReceiptReader(origin);
  const readCommandOutcome = config.commandOutcome ?? (config.dispatchImpl
    ? async () => undefined
    : (threadId: string, id: string, type?: string) => localCommandOutcome(origin, threadId, id, type));
  const writing = new Set<string>();
  const livePending = new Map<string, Promise<ThreadLive>>();
  const liveCache = new Map<string, {at: number; live: ThreadLive}>();

  const readOnlyHeaders = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'X-T3-Orchestration-Protocol': ORCHESTRATION_PROTOCOL,
  } as const;

  async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await doFetch(origin + path, {
        ...init,
        signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
        redirect: 'error',
        cache: 'no-store',
        headers: init?.headers ?? readOnlyHeaders,
      });
    } catch {
      throw new T3ClientError('unreachable', 'T3 Code is not reachable at the configured address.');
    }
    if (response.status === 401 || response.status === 403) {
      void response.body?.cancel().catch(() => {});
      throw new T3ClientError('unauthorized', 'T3 Code rejected the token (expired or missing a scope).');
    }
    if (response.status === 404) {
      void response.body?.cancel().catch(() => {});
      throw new T3ClientError('not_found', 'T3 Code does not know that thread.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new T3ClientError('response', `T3 Code returned HTTP ${response.status}.`);
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new T3ClientError('response', 'T3 Code returned a response this client does not understand.');
    }
  }

  async function getShell(fresh = false, signal?: AbortSignal): Promise<ShellSnapshot> {
    async function load(): Promise<ShellSnapshot> {
      const read = ++shellFetch;
      try {
        const snapshot = await requestJson<ShellSnapshot>(
          '/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1',
          {signal},
        );
        if (!Array.isArray(snapshot?.threads)) {
          throw new T3ClientError('response', 'T3 Code returned an unusable thread list.');
        }
        if (read < shellApplied) {
          if (shellCache) return shellCache.snapshot;
          throw new T3ClientError('unreachable', 'A newer access check failed.');
        }
        shellApplied = read;
        shellCache = {at: now(), snapshot};
        return snapshot;
      } catch (error) {
        if (read >= shellApplied) { shellApplied = read; shellCache = null; }
        throw error;
      }
    }
    if (fresh) return load();
    if (shellCache !== null && now() - shellCache.at < SHELL_CACHE_MS) return shellCache.snapshot;
    shellPending ??= load().finally(() => { shellPending = null; });
    return shellPending;
  }

  async function getThread(
    threadId: string, allowed: ShellThread, bounded = false, signal?: AbortSignal,
  ): Promise<ThreadProjection> {
    // Callers resolve the thread through T3_PROJECTS before asking for its detail.
    const suffix = bounded ? '/bounded' : '';
    const detail = await requestJson<{projection?: ThreadProjection} | ThreadProjection>(
      `/api/orchestration/threads/${encodeURIComponent(threadId)}${suffix}`,
      {signal},
    );
    const projection = 'projection' in detail && detail.projection ? detail.projection : (detail as ThreadProjection);
    if (!projection?.thread || projection.thread.id !== threadId) {
      throw new T3ClientError('response', 'T3 Code returned an unusable thread.');
    }
    if (!isTopLevel(projection.thread) || projection.thread.archivedAt != null || projection.thread.deletedAt != null ||
        (projection.thread.projectId !== undefined && projection.thread.projectId !== allowed.projectId)) {
      throw new T3ClientError('not_found', 'Thread access changed.');
    }
    return projection;
  }

  async function latestFor(thread: ShellThread): Promise<ShellLatestVisibleMessage | null> {
    if (!await assertAllowedThread(thread.id, false).catch(() => undefined)) return null;
    const at = now();
    const cached = transcriptCache.get(thread.id);
    if (cached !== undefined && cached.threadUpdatedAt === thread.updatedAt && at - cached.at < TRANSCRIPT_CACHE_MS) {
      return cached.latest;
    }
    try {
      const transcript = await requestJson<{items?: TranscriptItem[]}>(
        `/api/orchestration/threads/${encodeURIComponent(thread.id)}/transcript`,
      );
      if (!Array.isArray(transcript?.items) ||
          !await assertAllowedThread(thread.id, false).catch(() => undefined)) return null;
      const latest = latestVisibleFromTranscript(transcript.items);
      transcriptCache.set(thread.id, {threadUpdatedAt: thread.updatedAt, latest, at});
      return latest;
    } catch {
      // One thread's unreadable transcript must not empty the whole inbox.
      return null;
    }
  }

  /**
   * Project ids named by T3_PROJECTS. Resolved against the shell's project list
   * so ids and exact titles both work. An entry that matches nothing is logged
   * once (it is a config mistake, not thread content).
   */
  async function allowedProjectIds(snapshot: ShellSnapshot): Promise<Set<string>> {
    const {ids, unmatched} = resolveProjectAllowlist(snapshot, projectAllowlist);
    if (unmatched.length > 0 && !warnedUnmatched) {
      warnedUnmatched = true;
      console.warn('[t3] A T3_PROJECTS entry matched no project; nothing from it is read');
    }
    return ids;
  }

  /** Gate all single-thread operations before reading any thread content. */
  async function assertAllowedThread(threadId: string, fresh = true, signal?: AbortSignal): Promise<ShellThread> {
    const snapshot = await getShell(fresh, signal);
    const ids = await allowedProjectIds(snapshot);
    const thread = snapshot.threads.find((candidate) => candidate.id === threadId);
    if (!thread || !ids.has(thread.projectId) || !isOpenThread(thread)) {
      throw new T3ClientError('not_found', 'That thread is not visible in an allowed T3_PROJECTS project, so Pinpoint will not read it.');
    }
    return thread;
  }

  async function listAttention(): Promise<AttentionThread[]> {
    const snapshot = await getShell();
    const allowedIds = await allowedProjectIds(snapshot);
    // Privacy allowlist applies before attention rules, transcript reads and
    // deck builds, so a thread from another project never leaves this function.
    const scoped: ShellSnapshot = {
      ...snapshot,
      threads: (snapshot.threads ?? []).filter((thread) => allowedIds.has(thread.projectId)),
    };
    const {rows, needsTranscript} = attentionFromSnapshot(scoped, new Map(), now());

    // Resolve only threads that could still turn out to be plain replies.
    const resolved = new Map<string, ShellLatestVisibleMessage | null>();
    const limit = 6;
    for (let index = 0; index < needsTranscript.length; index += limit) {
      const batch = needsTranscript.slice(index, index + limit);
      const results = await Promise.all(batch.map((thread) => latestFor(thread)));
      batch.forEach((thread, offset) => resolved.set(thread.id, results[offset] ?? null));
    }

    const retried = attentionFromSnapshot(scoped, resolved, now());
    const merged = new Map<string, AttentionThread>();
    for (const row of [...rows, ...retried.rows]) merged.set(row.threadId, row);
    const current = await getShell();
    const allowedNow = await allowedProjectIds(current);
    const open = new Set(current.threads.filter((row) => allowedNow.has(row.projectId) && isOpenThread(row)).map((row) => row.id));
    refreshSecrets();
    return sortAttention([...merged.values()].filter((row) => open.has(row.threadId)).map((row) => ({
      ...row, title: redactDisplayText(row.title), project: redactDisplayText(row.project),
    })));
  }

  async function getSource(threadId: string): Promise<T3Source> {
    const allowed = await assertAllowedThread(threadId, false);
    const projection = await getThread(threadId, allowed);
    await assertAllowedThread(threadId, false);
    const source = sourceFromProjection(projection);
    // Earlier user instructions are legitimate evidence for a flag. Only the
    // last few are needed to ground one short why line.
    const history = (projection.messages ?? [])
      .filter((message) => message.role === 'user' && message.text.trim().length > 0)
      .slice(-6)
      .map((message) => ({ role: 'user' as const, text: message.text.trim().slice(0, 2_000) }));
    return history.length > 0 ? { ...source, history } : source;
  }

  async function threadLive(threadId: string): Promise<ThreadLive> {
    const allowed = await assertAllowedThread(threadId, false);
    refreshSecrets();
    const cached = liveCache.get(threadId);
    if (cached && now() - cached.at < LIVE_CACHE_MS) {
      return {...cached.live, title: redactDisplayText(cached.live.title), progress: cached.live.progress.map(redactDisplayText)};
    }
    const pending = livePending.get(threadId);
    if (pending) return pending;
    const read = (async () => {
      const projection = await getThread(threadId, allowed, true);
      await assertAllowedThread(threadId, false);
      refreshSecrets();
      const runId = allowed.activeRunId ?? undefined;
      const progress: string[] = [];
      const visible = projection.visibleTurnItems ?? [];
      // Walk only the bounded, visible transcript; Never traverse reasoning or tool records.
      for (let i = visible.length - 1; i >= 0 && progress.length < 3; i -= 1) {
        const entry = visible[i]!;
        const item = entry.item;
        if (entry.visibility !== 'local' || item.type !== 'assistant_message' ||
            (entry.sourceThreadId && entry.sourceThreadId !== threadId) ||
            (runId && item.runId !== runId) || typeof item.text !== 'string') continue;
        const clean = redactDisplayText(item.text);
        const lines = clean.split(/\r?\n/);
        for (let j = lines.length - 1; j >= 0 && progress.length < 3; j -= 1) {
          const line = redactDisplayText(oneLine(stripInlineMarkdown(lines[j]!))).slice(0, 180);
          if (line) progress.push(line);
        }
      }
      let latest: T3Source | undefined;
      try { latest = sourceFromProjection(projection); } catch { /* no answer yet */ }
      const state: ThreadLive['state'] = allowed.pendingRuntimeRequest
        ? 'needs-you'
        : isWorkingThread(allowed) ? 'working'
        : latest?.kind === 'plan' || latest?.kind === 'question' ? 'needs-you'
        : allowed.status === 'failed' ? 'failed' : 'idle';
      const live: ThreadLive = {
        threadId, title: redactDisplayText(allowed.title), state,
        ...(runId ? {runId} : {}),
        ...(runStart(allowed) ? {startedAt: runStart(allowed)} : {}),
        progress: progress.reverse(),
        ...(latest ? {latestMessageId: latest.sourceMessageId} : {}),
        updatedAt: projection.updatedAt ?? allowed.updatedAt,
      };
      if (liveCache.size >= 256) liveCache.delete(liveCache.keys().next().value!);
      liveCache.set(threadId, {at: now(), live});
      return live;
    })().finally(() => livePending.delete(threadId));
    livePending.set(threadId, read);
    return read;
  }

  async function steerThread(
    allowed: ShellThread, input: ThreadMessageInput, ids: {commandId: string; messageId: string},
  ): Promise<ThreadMessageResult> {
    const threadId = allowed.id;
    const fail = (code: NonNullable<ThreadMessageResult['code']>, error: string) => messageFailure(threadId, code, error);
    const expectedRunId = input.expectedRunId;
    const text = input.text;
    // Check the snapshot first to avoid opening a socket for an already stale
    // request. Recheck from fresh T3 state after the socket is open.
    if (!expectedRunId || allowed.activeRunId !== expectedRunId || allowed.latestRunStopRequested &&
        allowed.latestRunId === expectedRunId) return fail('run_finished', 'That run has finished.');
    if (!text?.trim() || text.trimStart().startsWith('/')) return fail('not_allowed', 'Steer needs a plain instruction.');

    const payload: Record<string, unknown> = {
      type: 'message.dispatch', ...ids, threadId, text, attachments: [],
      createdBy: 'user', creationSource: 'mobile',
      dispatchMode: {type: 'steer_active', targetRunId: expectedRunId},
    };
    let target: {providerTurnId: string; attemptId: string; driver?: string} | undefined;
    let acknowledged = false;
    try {
      await dispatchCommand(payload, async (signal) => {
        const fresh = await checkSendAccess(threadId, signal);
        allowed = fresh;
        const finished = () => new MessagePreflightError('run_finished', 'That run has finished.');
        if (fresh.activeRunId !== expectedRunId ||
            (fresh.latestRunStopRequested && fresh.latestRunId === expectedRunId)) throw finished();
        const projection = await getThread(threadId, fresh, false, signal);
        if ((projection.turnItems ?? []).map(turnItemBody).some((item) =>
          item.runId === expectedRunId && item.type === 'run_interrupt_request')) throw finished();
        const run = projection.runs?.find((candidate) => candidate.id === expectedRunId);
        if (!run || !['preparing', 'starting', 'running', 'waiting'].includes(run.status)) throw finished();
        if (fresh.pendingRuntimeRequest || projection.runtimeRequests?.some((request) => request.status === 'pending')) {
          throw new MessagePreflightError('not_allowed', 'Answer the prompt in T3 first.');
        }
        const turn = projection.providerTurns?.findLast((candidate) => candidate.runAttemptId === run.activeAttemptId);
        if (turn && ['completed', 'interrupted', 'failed', 'cancelled'].includes(turn.status)) throw finished();
        if (run.status !== 'running' || !run.activeAttemptId || turn?.status !== 'running' || !turn.id) {
          throw new MessagePreflightError('failed', 'That run is not ready to steer.');
        }
        const providerThread = projection.providerThreads?.find((entry) => entry.id === run.providerThreadId);
        const providerSession = projection.providerSessions?.find((entry) => entry.id === providerThread?.providerSessionId);
        if (!providerSession) throw new MessagePreflightError('failed', 'No running provider to steer.');
        const activeSteering = providerSession.capabilities?.turns?.supportsActiveSteering;
        if (activeSteering === false) throw new MessagePreflightError('unsupported', 'This provider cannot steer.');
        if (activeSteering !== true) throw new MessagePreflightError('failed', "Can't verify steering support.");
        const startText = projection.messages?.find((entry) => entry.id === run.userMessageId)?.text ?? '';
        if (/^\s*\/(?:compact|logout)\s*$/i.test(startText)) {
          throw new MessagePreflightError('not_allowed', 'Wait for maintenance to finish.');
        }
        if (!run.modelSelection || typeof run.modelSelection !== 'object') {
          throw new MessagePreflightError('failed', "Can't verify the run's model.");
        }
        // T3 can internally restart a steer that also changes provider/model.
        // Keep the active run's selection, not a picker change for its next run.
        payload.modelSelection = run.modelSelection;
        target = {providerTurnId: turn.id, attemptId: run.activeAttemptId, driver: providerSession.driver};
      });
      acknowledged = true;
    } catch (error) {
      if (error instanceof MessagePreflightError) return fail(error.code, error.message);
      if (error instanceof T3ClientError && error.code === 'not_found') return fail('not_allowed', 'Thread is not allowed.');
      if (!(error instanceof T3ClientError) || !error.mayHaveDispatched) {
        return fail('failed', 'Could not submit to T3.');
      }
      // The frame left the socket. A timeout/close is not evidence it failed.
      // Confirm by the same message ID, and never submit a second frame.
    }

    return confirmMessage(threadId, ids, acknowledged, expectedRunId, target);
  }

  async function confirmMessage(
    threadId: string, ids: {commandId: string; messageId: string}, acknowledged: boolean,
    expectedRunId?: string, target?: {providerTurnId: string; attemptId: string; driver?: string},
  ): Promise<ThreadMessageResult> {
    const deadline = performance.now() + (config.steerConfirmationMs ?? STEER_CONFIRM_MS);
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
    let accepted = acknowledged;
    do {
      let allowed: ShellThread;
      try { allowed = await assertAllowedThread(threadId, true, signal); }
      catch { break; } // Revoked (or uncheckable) access stops ALL confirmation reads.
      try {
        // Read the receipt BEFORE the projection. The effect worker can mark
        // success after moving the same message to a new run; don't classify
        // a pre-receipt snapshot of the old run as live delivery.
        const receiptAt = target && await readSteerReceipt({
          ...ids, threadId, providerTurnId: target.providerTurnId,
        });
        accepted ||= Boolean(receiptAt);
        if (target) allowed = await checkSendAccess(threadId, signal);
        const observed = observeMessage(
          await getThread(threadId, allowed, true, signal), ids.messageId, expectedRunId, target, receiptAt,
        );
        accepted ||= observed.accepted;
        if (observed.mode) return {ok: true, threadId, delivered: 't3', mode: observed.mode};
      } catch (error) {
        if (error instanceof MessagePreflightError ||
            (error instanceof T3ClientError && ['not_found', 'unauthorized'].includes(error.code))) break;
        // A transient read failure cannot justify a resend or a delivery claim.
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await sleep(Math.min(STEER_POLL_MS, remaining));
    } while (!signal.aborted);
    return accepted ? {ok: true, threadId, delivered: 't3'} :
      messageFailure(threadId, 'send_unconfirmed', 'Send unconfirmed. Check T3.');
  }

  async function checkSendAccess(threadId: string, signal?: AbortSignal): Promise<ShellThread> {
    try { return await assertAllowedThread(threadId, true, signal); }
    catch { throw new MessagePreflightError('not_allowed', 'Thread is not allowed.'); }
  }

  function requireFreeThread(shell: ShellThread, projection?: ThreadProjection): void {
    const waiting = shell.pendingRuntimeRequest ||
      projection?.runtimeRequests?.some((request) => request.status === 'pending');
    if (waiting) throw new MessagePreflightError('not_allowed', 'Answer the prompt in T3 first.');
    if (shell.activeRunId || shell.status === 'waiting' || WORKING_STATUSES.has(shell.status) ||
        projection?.runs?.some((run) => WORKING_STATUSES.has(run.status) || run.status === 'waiting')) {
      throw new MessagePreflightError('not_allowed', 'Wait for the running turn.');
    }
  }

  async function approveThread(
    threadId: string, input: ThreadMessageInput, identity: ReturnType<typeof messageRequestIdentity>,
    journal: MessageJournal,
  ): Promise<ThreadMessageResult> {
    const fail = (code: NonNullable<ThreadMessageResult['code']>, error: string) => messageFailure(threadId, code, error);
    const version = input.expectedSourceVersion;
    const message = input.expectedMessageId;
    if (!message || !version) return fail('changed', 'Open the output again before approving.');

    const check = async (signal?: AbortSignal) => {
      const shell = await checkSendAccess(threadId, signal);
      const projection = await getThread(threadId, shell, false, signal);
      if (shell.pendingRuntimeRequest ||
          projection.runtimeRequests?.some((request) => request.status === 'pending')) {
        throw new MessagePreflightError('not_allowed', 'Answer the prompt in T3 first.');
      }
      let source: T3Source;
      try { source = sourceFromProjection(projection); }
      catch { throw new MessagePreflightError('changed', 'Output changed. Open it again.'); }
      refreshSecrets();
      const visible = redactSourceText(source.text);
      if (source.sourceMessageId !== message || sourceVersion(source.sourceMessageId, visible) !== version) {
        throw new MessagePreflightError('changed', 'Output changed. Open it again.');
      }
      if (containsPrivateText(source.text) || source.kind === 'question') {
        throw new MessagePreflightError('not_allowed', 'Review and approve this in T3.');
      }
      requireFreeThread(shell, projection);
      const mode = projection.thread.interactionMode;
      if (source.kind === 'plan' && mode !== 'default' && mode !== 'plan') {
        throw new MessagePreflightError('unsupported', "Can't verify this T3 plan mode.");
      }
      return {source, mode};
    };

    let claimed = false;
    let modeOff = false;
    let stage: 'check' | 'mode' | 'message' = 'check';
    try {
      if (journal.hasApproval(threadId, version)) return fail('changed', 'Approval already requested. Check T3.');
      const original = await check();
      const reservation = journal.claimApproval(threadId, version, identity.commandId);
      if (reservation === 'used') return fail('changed', 'Approval already requested. Check T3.');
      if (reservation === 'full') return fail('failed', 'Approval records full. Nothing sent.');
      claimed = true;

      if (original.source.kind === 'plan' && original.mode === 'plan') {
        // Protocol 2 has no command that both changes an existing thread's
        // mode and conditionally dispatches its plan. Recheck at each socket.
        stage = 'mode';
        await dispatchCommand({
          type: 'thread.interaction-mode.set', commandId: identity.modeId, threadId, interactionMode: 'default',
        }, async (signal) => {
          const current = await check(signal);
          if (current.mode !== 'plan') throw new MessagePreflightError('changed', 'Thread mode changed. Open it again.');
        });
        modeOff = true;
      }

      const extra = input.text ? `\n\n${input.text}` : '';
      stage = 'message';
      await dispatchCommand({
        type: 'message.dispatch', commandId: identity.commandId, messageId: identity.messageId,
        threadId, text: original.source.kind === 'plan'
          ? PLAN_IMPLEMENT_PREFIX + original.source.text + extra
          : 'Approved. Go ahead with the plan as written.' + extra,
        attachments: [], createdBy: 'user', creationSource: 'mobile',
        dispatchMode: {type: 'start_immediately'},
        ...(original.source.kind === 'plan' ? {sourcePlanRef: {threadId, planId: message}} : {}),
      }, async (signal) => {
        const current = await check(signal);
        if (current.source.kind !== original.source.kind || current.source.text !== original.source.text) {
          throw new MessagePreflightError('changed', 'Output changed. Open it again.');
        }
        if (original.source.kind === 'plan' && current.mode !== 'default') {
          throw new MessagePreflightError('changed', 'Thread mode changed. Open it again.');
        }
      });
      return confirmMessage(threadId, identity, true);
    } catch (error) {
      const definite = stage === 'check' || error instanceof MessagePreflightError ||
        (error instanceof T3ClientError && !error.mayHaveDispatched);
      // T3 has no conditional mode write. Even an ownership check would
      // leave a window to overwrite the user's choice before a rollback.
      if (!definite && stage === 'mode') return fail('failed', 'Plan mode may be off. Check T3.');
      let outcome: 'accepted' | 'rejected' | undefined;
      if (!definite && stage === 'message' && await assertAllowedThread(threadId).catch(() => undefined)) {
        outcome = await readCommandOutcome(threadId, identity.commandId);
      }
      if (!definite && outcome !== 'rejected') {
        // A missing or late receipt is not evidence that dispatch failed.
        // Never restore mode when a plan may already be executing.
        return confirmMessage(threadId, identity, outcome === 'accepted');
      }
      const preflight = error instanceof MessagePreflightError ? error :
        (error instanceof T3ClientError && error.code === 'not_found'
          ? new MessagePreflightError('not_allowed', 'Thread is not allowed.')
          : new MessagePreflightError('failed', 'Could not submit to T3.'));
      if (modeOff) return fail('failed', 'Plan mode may be off. Check T3.');
      if (claimed) journal.releaseApproval(threadId, version, identity.commandId);
      return fail(preflight.code, preflight.message);
    }
  }

  async function replyThread(
    threadId: string, input: ThreadMessageInput, identity: ReturnType<typeof messageRequestIdentity>,
  ): Promise<ThreadMessageResult> {
    const fail = (code: NonNullable<ThreadMessageResult['code']>, error: string) => messageFailure(threadId, code, error);
    const text = input.text;
    if (!text?.trim()) return fail('failed', 'Say what to send.');
    const payload: Record<string, unknown> = {
      type: 'message.dispatch', commandId: identity.commandId, messageId: identity.messageId,
      threadId, text, attachments: [], createdBy: 'user', creationSource: 'mobile',
    };
    try {
      await dispatchCommand(payload, async (signal) => {
        const allowed = await checkSendAccess(threadId, signal);
        if (allowed.pendingRuntimeRequest) throw new MessagePreflightError('not_allowed', 'Answer the prompt in T3 first.');
        payload.dispatchMode = {type: allowed.activeRunId || WORKING_STATUSES.has(allowed.status)
          ? 'queue_after_active' : 'start_immediately'};
      });
      return confirmMessage(threadId, identity, true);
    } catch (error) {
      if (error instanceof MessagePreflightError) return fail(error.code, error.message);
      if (error instanceof T3ClientError && error.mayHaveDispatched) return confirmMessage(threadId, identity, false);
      return fail('failed', 'Could not submit to T3.');
    }
  }

  async function threadMessage(
    threadId: string,
    input: ThreadMessageInput,
    deviceId: string,
    requestKey?: string,
  ): Promise<ThreadMessageResult> {
    const fail = (code: NonNullable<ThreadMessageResult['code']>, error: string) => messageFailure(threadId, code, error);
    if (!validRequestKey(requestKey)) return fail('failed', 'Request key required. Nothing sent.');
    // Every request, even a duplicate whose result is already known, must
    // have access now. If T3 can't check access, return no saved result.
    const allowed = await assertAllowedThread(threadId).catch(() => undefined);
    if (!allowed) return fail('not_allowed', 'Thread is not allowed.');
    if (!replayDir) return fail('failed', 'Request records unavailable.');
    const identity = messageRequestIdentity(threadId, input, deviceId, requestKey);
    const previous = pendingMessages.get(identity.keyHash);
    if (previous) {
      if (previous.fingerprint !== identity.fingerprint) return fail('changed', 'Request key already used.');
      const result = await previous.result;
      return await assertAllowedThread(threadId).catch(() => undefined) ? result :
        fail('not_allowed', 'Thread is not allowed.');
    }
    if (pendingMessages.size >= 256) return fail('failed', 'Too many sends. Try again soon.');

    const run = (async () => {
      let journal: MessageJournal | undefined;
      let locked = false;
      let reserved = false;
      try {
        journal = await MessageJournal.open(replayDir);
        const stored = journal.claim(threadId, identity, input.intent, now());
        if (stored) {
          return await assertAllowedThread(threadId).catch(() => undefined) ? stored :
            fail('not_allowed', 'Thread is not allowed.');
        }
        reserved = true;
        refreshSecrets();
        let result: ThreadMessageResult;
        if (containsPrivateText(input.text)) {
          result = fail('not_allowed', 'Remove private text before sending.');
        } else if (writing.has(threadId)) {
          result = fail('failed', 'Another message is being sent.');
        } else {
          writing.add(threadId);
          locked = true;
          if (input.intent === 'steer') {
            result = await steerThread(allowed, input, {commandId:identity.commandId, messageId:identity.messageId});
          } else if (input.intent === 'approve') {
            result = await approveThread(threadId, input, identity, journal);
          } else {
            result = await replyThread(threadId, input, identity);
          }
        }
        try { journal.save(identity, result); }
        catch { return fail('send_unconfirmed', 'Send unconfirmed. Check T3.'); }
        return result;
      } catch {
        return reserved ? fail('send_unconfirmed', 'Send unconfirmed. Check T3.') : fail('failed', 'Request records unavailable.');
      } finally {
        try { journal?.close(); } catch { /* Side files start private; a later write fails closed. */ }
        if (locked) {
          writing.delete(threadId);
          shellCache = null;
          liveCache.delete(threadId);
        }
      }
    })();
    pendingMessages.set(identity.keyHash, {fingerprint:identity.fingerprint, result:run});
    try { return await run; } finally { pendingMessages.delete(identity.keyHash); }
  }

  async function dispatchReviewCommand(
    payload: Record<string, unknown>, prepare: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const review = reviewDispatch.getStore();
    if (review?.writes === undefined || review.threadId !== payload.threadId) {
      return dispatchCommand(payload, prepare);
    }
    try {
      await dispatchCommand(payload, prepare);
    } catch (error) {
      if (error instanceof MessagePreflightError || error instanceof HttpError ||
          (error instanceof T3ClientError && !error.mayHaveDispatched)) {
        throw new ReviewNotSentError(error);
      }
      const commandId = String(payload.commandId);
      const type = String(payload.type);
      let outcome: 'accepted' | 'rejected' | undefined;
      if (await assertAllowedThread(review.threadId, true).catch(() => undefined)) {
        outcome = await readCommandOutcome(review.threadId, commandId, type).catch(() => undefined);
      }
      if (outcome === 'rejected') throw new ReviewNotSentError(error);
      if (outcome !== 'accepted') {
        if (type !== 'message.dispatch' || !(await confirmMessage(
          review.threadId, {commandId, messageId:String(payload.messageId)}, false,
        )).ok) throw error;
      }
    }
    review.writes++;
  }

  async function sendMessage(threadId: string, text: string, options?: SendOptions): Promise<void> {
    const allowed = await assertAllowedThread(threadId);
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new T3ClientError('send_failed', 'Refusing to send an empty message.');
    }
    refreshSecrets();
    if (containsPrivateText(text)) throw new T3ClientError('send_failed', 'Remove private text before sending.');
    const review = reviewDispatch.getStore();
    const expected = options?.expectedSource ??
      (review?.threadId === threadId && review.source.kind !== 'question' ? review.source : undefined);
    if (options?.sourcePlanId !== undefined) {
      throw new T3ClientError('send_failed', 'Open the plan and use Approve.');
    }
    const payload: Record<string, unknown> = {
      type: 'message.dispatch', commandId: randomUUID(), threadId, messageId: randomUUID(),
      text, attachments: [], createdBy: 'user', creationSource: 'web',
    };
    try {
      await dispatchReviewCommand(payload, async (signal) => {
        const current = await checkSendAccess(threadId, signal);
        if (expected) {
          const projection = await getThread(threadId, current, false, signal);
          let source: T3Source;
          try { source = sourceFromProjection(projection); } catch { throw reviewChanged(); }
          if (source.sourceMessageId !== expected.sourceMessageId || source.text !== expected.text) throw reviewChanged();
        }
        payload.dispatchMode = {type: current.activeRunId || WORKING_STATUSES.has(current.status)
          ? 'queue_after_active' : 'start_immediately'};
      });
    } catch (error) {
      if (!cliFallback || review?.writes !== undefined || expected || allowed.activeRunId ||
          WORKING_STATUSES.has(allowed.status) || !(error instanceof T3ClientError) ||
          error.mayHaveDispatched) throw error;
      const current = await assertAllowedThread(threadId);
      if (current.activeRunId || WORKING_STATUSES.has(current.status) || current.pendingRuntimeRequest) throw error;
      await sendViaCli(threadId, text, cliPath, timeoutMs);
    }
  }

  async function readQuestionState(
    threadId: string, requestId: string, version: string,
  ): Promise<'answered' | 'waiting' | 'unknown'> {
    const allowed = await assertAllowedThread(threadId, true);
    const projection = await getThread(threadId, allowed, false);
    const questions = questionsForRequest(projection, requestId);
    if (!questions.length || sourceVersion(requestId, JSON.stringify(questions)) !== version) return 'unknown';
    const request = projection.runtimeRequests?.find((item) => item.id === requestId && item.kind === 'user_input');
    if (request?.status === 'resolved') return 'answered';
    return findPendingUserInput(projection)?.id === requestId ? 'waiting' : 'unknown';
  }

  async function questionAnswerState(
    threadId: string, requestId: string, version: string, commandId: string,
  ): Promise<'answered' | 'rejected_waiting' | 'unknown'> {
    try {
      await assertAllowedThread(threadId, true);
      const outcome = await readCommandOutcome(threadId, commandId, 'runtime-request.respond').catch(() => undefined);
      const state = await readQuestionState(threadId, requestId, version);
      if (state === 'answered') return 'answered';
      return outcome === 'rejected' && state === 'waiting' ? 'rejected_waiting' : 'unknown';
    } catch { return 'unknown'; }
  }

  async function answerQuestion(
    threadId: string,
    requestId: string,
    answers: Record<string, string>,
  ): Promise<void> {
    await assertAllowedThread(threadId);
    if (typeof requestId !== 'string' || requestId.length === 0 || Object.keys(answers ?? {}).length === 0) {
      throw new T3ClientError('send_failed', 'Refusing to answer with no request id or answers.');
    }
    refreshSecrets();
    if (Object.values(answers).some(containsPrivateText)) {
      throw new T3ClientError('send_failed', 'Remove private text before sending.');
    }
    const review = reviewDispatch.getStore();
    const version = review?.source.question?.version;
    if (review?.threadId !== threadId || review.writes === undefined || !review.answerCommandId ||
        review.source.question?.requestId !== requestId || !version) {
      throw new T3ClientError('send_failed', 'Answer from a confirmed review.');
    }
    // A reservation is for one provider attempt, even if another caller in
    // this context tries to reuse it after a lost response.
    const commandId = review.answerCommandId;
    delete review.answerCommandId;
    const payload: Record<string, unknown> = {type:'runtime-request.respond', commandId, threadId, requestId};
    try {
      await dispatchReviewCommand(payload, async (signal) => {
        const allowed = await checkSendAccess(threadId, signal);
        const projection = await getThread(threadId, allowed, false, signal);
        if (findPendingUserInput(projection)?.id !== requestId) {
          throw new T3ClientError('send_failed', 'That question is no longer pending.');
        }
        const questions = questionsForRequest(projection, requestId);
        if (sourceVersion(requestId, JSON.stringify(questions)) !== version) throw reviewChanged();
        // Turn a unique glasses label back into the full provider label.
        const selected = Object.fromEntries(Object.entries(answers).map(([id, answer]) => {
          const options = questions.find((question) => question.id === id)?.options ?? [];
          if (options.some((option) => option.label === answer)) return [id, answer];
          const matches = options.filter((option) => makeGlance(redactDisplayText(option.label), 24) === answer);
          if (matches.length > 1) throw reviewChanged();
          return [id, matches[0]?.label ?? answer];
        }));
        const normalized = normalizeAnswers(questions, selected);
        if (Object.values(normalized).some(containsPrivateText)) {
          throw new T3ClientError('send_failed', 'Remove private text before sending.');
        }
        payload.answers = normalized;
      });
    } catch (error) {
      if (error instanceof ReviewNotSentError) {
        const state = await readQuestionState(threadId, requestId, version).catch(() => 'unknown');
        if (state !== 'waiting') throw new Error('The question could not be verified as waiting.');
      }
      throw error;
    }
  }

  async function status(): Promise<Pick<AgentStatus, 'working' | 'doneToday'>> {
    const snapshot = await getShell();
    const allowedIds = await allowedProjectIds(snapshot);
    const scoped = (snapshot.threads ?? []).filter((thread) => allowedIds.has(thread.projectId));
    return statusFromSnapshot(scoped, now());
  }

  async function activity(sinceMs: number): Promise<AgentUpdate[]> {
    const snapshot = await getShell();
    const allowedIds = await allowedProjectIds(snapshot);
    const nowMs = now();
    const candidates = (snapshot.threads ?? [])
      .filter((thread) => allowedIds.has(thread.projectId))
      .filter((thread) => isOpenThread(thread) && !isSettled(thread) && !isSnoozed(thread, nowMs) && !isWorkingThread(thread))
      .filter((thread) => (parseTime(thread.updatedAt) ?? 0) >= sinceMs)
      .sort((a, b) => (parseTime(b.updatedAt) ?? 0) - (parseTime(a.updatedAt) ?? 0))
      .slice(0, ACTIVITY_THREADS);

    refreshSecrets();
    const updates: AgentUpdate[] = [];
    for (let index = 0; index < candidates.length; index += 6) {
      const batch = candidates.slice(index, index + 6);
      const latest = await Promise.all(
        batch.map((thread) => normalizeLatest(thread.latestVisibleMessage) ?? latestFor(thread)),
      );
      batch.forEach((thread, offset) => {
        const message = latest[offset] ?? null;
        let kind: AgentUpdate['kind'] | null = null;
        if (thread.pendingRuntimeRequest?.kind === 'user_input') kind = 'question';
        else if (thread.hasActionableProposedPlan === true) kind = 'plan';
        else if (thread.status === 'failed') kind = 'failed';
        else if (DONE_STATUSES.has(thread.status) && message?.role === 'assistant') kind = 'replied';
        if (kind === null) return;
        updates.push({
          threadId: thread.id,
          title: redactDisplayText(thread.title || 'Untitled thread'),
          kind,
          text: message?.role === 'assistant' ? redactDisplayText(message.text) : '',
          key: `${thread.id}:${message?.id || thread.updatedAt}:${kind}`,
          at: message?.updatedAt || thread.updatedAt,
        });
      });
    }
    return updates;
  }

  const pendingTasks = new Map<string, {fingerprint: string; result: Promise<TaskStartResult>}>();

  /** Start once, using the same durable key/content reservation as review sends. */
  async function startTask(input: {text: string; title: string; requestKey?: string}): Promise<TaskStartResult> {
    if (!validRequestKey(input.requestKey)) {
      return {ok:false, code:'client_update_required', error:'Update Pinpoint on your glasses'};
    }
    const text = input.text.trim();
    if (!text) return {ok:false, error:'Nothing to hand off.'};
    refreshSecrets();
    if (containsPrivateText(text) || containsPrivateText(input.title)) {
      return {ok:false, code:'not_allowed', error:'Remove private text before sending.'};
    }
    if (!replayDir) return {ok:false, code:'failed', error:'Task records unavailable.'};

    const key = sourceVersion('task-request-key', input.requestKey);
    const content = sourceVersion('task-content', text);
    const fingerprint = sourceVersion(content, input.title);
    const pending = pendingTasks.get(key);
    if (pending) return pending.fingerprint === fingerprint ? pending.result :
      {ok:false, code:'changed', error:'Request key already used.'};
    if (pendingTasks.size >= 256) return {ok:false, code:'failed', error:'Too many tasks. Try again soon.'};

    const result = startTaskOnce(replayDir, key, fingerprint, content, text, input.title);
    pendingTasks.set(key, {fingerprint, result});
    try { return await result; }
    finally { pendingTasks.delete(key); }
  }

  async function startTaskOnce(
    dataDir: string, key: string, fingerprint: string, content: string, text: string, title: string,
  ): Promise<TaskStartResult> {
    const unavailable = {ok:false, code:'failed', error:'Task records unavailable.'};
    const journal = await MessageJournal.open(dataDir).catch(() => undefined);
    if (!journal) return unavailable;
    // The title is derived from the spoken words. Regenerate it for the
    // response only, never store it or the instruction in the journal.
    const display = (record: TaskStartRecord): TaskStartResult => record.ok
      ? {ok:true, threadId:record.threadId, title, agent:record.agent}
      : {ok:false, code:record.code, error:record.error};
    const save = (record: TaskStartRecord, release: boolean) => {
      try { journal.finishReview(key, record, release); return display(record); }
      catch { return display(TASK_START_UNCONFIRMED); }
    };

    try {
      let previous: TaskStartRecord | undefined;
      try {
        previous = journal.claimReview(key, fingerprint, fingerprint, content, content, TASK_START_UNCONFIRMED);
      } catch { return unavailable; }
      if (previous) {
        if (previous.ok && (!previous.threadId ||
            !await assertAllowedThread(previous.threadId, true).catch(() => undefined))) {
          return display(TASK_START_UNCONFIRMED);
        }
        return display(previous);
      }

      const snapshot = await getShell(true).catch(() => undefined);
      if (!snapshot) {
        return save({ok:false, delivered:'t3', code:'failed', error:'Could not reach T3 before starting.'}, true);
      }
      // The shell includes the project's selected model. Keep that default
      // (including its options); choose Codex up front only for an explicit
      // null default. Older shells without the field get one native attempt.
      type TaskProject = ShellProject & {archivedAt?: string | null; defaultModelSelection?: {instanceId?: string} | null};
      const projects = (snapshot.projects ?? [] as TaskProject[]).filter((p: TaskProject) => !p.archivedAt);
      const ids = resolveProjectAllowlist({projects}, projectAllowlist).ids;
      const project = projectAllowlist.flatMap((entry) => [...resolveProjectAllowlist({projects}, [entry]).ids])
        .map((id) => projects.find((p) => p.id === id && ids.has(p.id)) as TaskProject | undefined)
        .find((candidate) => candidate !== undefined);
      if (!project) {
        return save({ok:false, delivered:'t3', code:'not_allowed', error:'No allowed project for this task.'}, true);
      }
      let provider = firstEnv(env, 'PINPOINT_TASK_PROVIDER', 'taskProvider');
      let model = firstEnv(env, 'PINPOINT_TASK_MODEL', 'taskModel');
      if (!(provider && model) && project.defaultModelSelection === null) {
        provider = TASK_FALLBACK_PROVIDER;
        model = TASK_FALLBACK_MODEL;
      }
      const args = ['thread', 'start', project.id, '-', '--title', title, '--json'];
      if (provider && model) args.push('--provider', provider, '--model', model);

      const output = await runTaskCli(cliPath, args, text, Math.max(timeoutMs, 30_000));
      if (output.status === 'not_started') {
        return save({ok:false, delivered:'t3', code:'failed', error:'Could not launch the T3 CLI.'}, true);
      }
      if (output.status !== 'exited' || output.code !== 0) return save(TASK_START_UNCONFIRMED, false);
      const started = parseStartedThread(output.stdout);
      if (!started.threadId || (started.projectId && started.projectId !== project.id)) {
        return save(TASK_START_UNCONFIRMED, false);
      }

      shellCache = null;
      const agent = agentLabel((provider && model ? provider : undefined) ??
        started.agent ?? project.defaultModelSelection?.instanceId);
      // Once the exact result is known, a deliberately new action with the
      // same words is allowed. The original request key remains reserved.
      return save({ok:true, delivered:'t3', threadId:started.threadId, agent}, true);
    } catch {
      // A reservation can outlive the process. Never authorize another
      // launch when the result couldn't be safely saved or read back.
      return display(TASK_START_UNCONFIRMED);
    } finally {
      try { journal.close(); } catch { /* The durable reservation still prevents a retry. */ }
    }
  }

  // --- WebSocket dispatch (same path as the T3 web app) ---

  async function websocketTicket(): Promise<string> {
    const ticket = await requestJson<{ticket?: string}>('/api/auth/websocket-ticket', {
      method: 'POST',
      headers: {Authorization: `Bearer ${token}`},
    });
    if (typeof ticket?.ticket !== 'string' || ticket.ticket.length === 0) {
      throw new T3ClientError('response', 'T3 Code did not issue a WebSocket ticket.');
    }
    return ticket.ticket;
  }

  async function dispatchCommand(
    payload: Record<string, unknown>, prepare?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (config.dispatchImpl) {
      await prepare?.(AbortSignal.timeout(timeoutMs));
      return config.dispatchImpl(payload);
    }
    if (typeof WebSocket !== 'function') {
      throw new T3ClientError('send_failed', 'This Node build has no WebSocket support.');
    }
    const ticket = await websocketTicket();
    const wsOrigin = origin.replace(/^http/, 'ws');
    const url = `${wsOrigin}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL}&wsTicket=${encodeURIComponent(ticket)}`;
    const requestId = 1;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let submitted = false;
      let socket: WebSocket;
      const preparing = new AbortController();
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        preparing.abort();
        try {
          socket?.close();
        } catch {
          // Ignore: closing an already-closed socket.
        }
        if (error instanceof T3ClientError) reject(new T3ClientError(error.code, error.message, submitted));
        else if (error !== undefined) reject(error);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(new T3ClientError('send_failed', 'T3 Code did not confirm the command in time.')),
        timeoutMs,
      );

      try {
        socket = new WebSocket(url);
      } catch {
        return finish(new T3ClientError('send_failed', 'Could not open a WebSocket to T3 Code.'));
      }

      socket.onopen = () => {
        const submit = () => {
          if (settled) return;
          try {
            socket.send(JSON.stringify({
              _tag: 'Request',
              id: requestId,
              tag: 'orchestration.dispatchCommand',
              payload,
              headers: [],
            }));
            submitted = true;
          } catch {
            finish(new T3ClientError('send_failed', 'Could not submit to T3 Code.'));
          }
        };
        if (prepare) void prepare(preparing.signal).then(submit, finish);
        else submit();
      };

      socket.onmessage = (event) => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const tag = message._tag;
        if (tag === 'Chunk') {
          // Unary commands should not stream; acknowledge so the server window advances.
          socket.send(JSON.stringify({_tag: 'Ack', requestId}));
          return;
        }
        if (tag === 'Exit') {
          const exit = message.exit as {_tag?: string; cause?: unknown} | undefined;
          if (exit?._tag === 'Success') return finish();
          return finish(new T3ClientError('send_failed', describeRpcFailure(exit)));
        }
        if (tag === 'Defect') {
          return finish(new T3ClientError('send_failed', 'T3 Code failed to run that command.'));
        }
      };

      socket.onerror = () => finish(new T3ClientError('send_failed', 'The T3 Code socket failed.'));
      socket.onclose = () => finish(new T3ClientError('send_failed', 'T3 Code closed the socket before confirming.'));
    });
  }

  return {
    listAttention, getSource, sendMessage, answerQuestion, questionAnswerState, status, activity, startTask,
    assertAllowedThread: async (threadId, fresh) => { await assertAllowedThread(threadId, fresh); },
    threadLive, threadMessage,
  };
}

function describeRpcFailure(exit: {cause?: unknown} | undefined): string {
  const causes = Array.isArray(exit?.cause) ? exit.cause : [];
  for (const reason of causes) {
    if (reason && typeof reason === 'object' && (reason as {_tag?: string})._tag === 'Fail') {
      const error = (reason as {error?: {message?: unknown}}).error;
      const message = error?.message;
      if (typeof message === 'string' && message.trim().length > 0) {
        return `T3 Code rejected the command: ${message.slice(0, 300)}`;
      }
    }
  }
  return 'T3 Code rejected the command.';
}

/** Fallback used only when the WebSocket path fails. */
async function sendViaCli(
  threadId: string,
  text: string,
  cliPath: string,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let stderr = '';
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (error?: T3ClientError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(
      () => {
        child?.kill('SIGTERM');
        finish(new T3ClientError('send_failed', 'The t3 CLI did not finish in time.'));
      },
      Math.max(timeoutMs, 30_000),
    );

    try {
      child = spawn(cliPath, ['thread', 'send', threadId, '-'], {
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    } catch {
      return finish(new T3ClientError('send_failed', 'Could not start the t3 CLI.'));
    }
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4_000) stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(new T3ClientError('send_failed', 'Could not start the t3 CLI.')));
    child.on('close', (code) => {
      if (code === 0) return finish();
      if (code === 2) return finish(new T3ClientError('send_failed', 'The thread is waiting for an answer.'));
      finish(new T3ClientError('send_failed', 'The t3 CLI could not deliver the message.'));
    });
    child.stdin?.on('error', () => {
      // The CLI may exit before reading stdin; the close handler reports the failure.
    });
    child.stdin?.end(text);
  });
}

/** Run the t3 CLI with the message on stdin. Never throws; output is bounded. */
type TaskCliOutcome =
  | {status: 'not_started' | 'uncertain'}
  | {status: 'exited'; code: number; stdout: string};

async function runTaskCli(
  cliPath: string, args: string[], stdin: string, timeoutMs: number,
): Promise<TaskCliOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let unreadable = false;
    let spawned = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (outcome: TaskCliOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      finish({status:'uncertain'});
      child?.kill('SIGTERM');
    }, timeoutMs);
    try {
      child = spawn(cliPath, args, {stdio: ['pipe', 'pipe', 'ignore']});
    } catch {
      return finish({status:'not_started'});
    }
    child.once('spawn', () => { spawned = true; });
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (!unreadable && size <= 20_000) chunks.push(chunk);
      else unreadable = true;
    });
    child.stdout?.once('error', () => { unreadable = true; });
    child.once('error', (error: NodeJS.ErrnoException) => finish({
      status: !spawned && ['ENOENT','EACCES','ENOTDIR','ENOEXEC'].includes(error.code ?? '') ? 'not_started' : 'uncertain',
    }));
    child.once('close', (code, signal) => finish(
      signal || code === null || unreadable ? {status:'uncertain'} :
        {status:'exited', code, stdout:Buffer.concat(chunks).toString('utf8')},
    ));
    child.stdin?.on('error', () => { unreadable = true; });
    child.stdin?.end(stdin);
  });
}
