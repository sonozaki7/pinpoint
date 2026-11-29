import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Deck } from '../../../shared/contract.js';
import { composeReview } from '../src/core/composer.js';
import { requireSentence } from '../src/core/sentences.js';
import { DeckStore } from '../src/core/decks.js';
import { readEnv } from '../src/core/env.js';
import { FakeTelegramNotifier } from '../src/core/fakes.js';
import { ReviewStore } from '../src/core/reviews.js';
import { PinpointService } from '../src/core/service.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import { createApp } from '../src/http/app.js';
import { createT3Client, T3ClientError, type ShellThread, type ThreadProjection } from '../src/t3/index.js';
import { stubVoice } from './helpers.js';
import { NotionReviewSource } from '../src/sources/notion.js';
import { NotionConnector } from '../src/connectors/notion.js';
import { reviewDispatch } from '../src/core/review-binding.js';
import type { ReviewSource } from '../src/sources/types.js';
import { MESSAGE_RECEIPT_TTL_MS, MessageJournal } from '../src/t3/message-replay.js';

const at = new Date().toISOString();
const startedAt = new Date(Date.now() - 125_000).toISOString();

function thread(id = 'thread', override: Partial<ShellThread> = {}): ShellThread {
  return {
    id, title: 'Real title', projectId: 'allowed', status: 'idle', updatedAt: at, createdAt: at,
    archivedAt: null, deletedAt: null, settledAt: null, activeRunId: null,
    latestVisibleMessage: {id: 'answer-id', role: 'assistant', text: 'Short summary', updatedAt: at},
    ...override,
  };
}

function harness(steerConfirmationMs = 45, dataDir?: string, extraEnv: Record<string, string> = {}) {
  if (!dataDir) {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-t3-control-'));
    temp.push(dataDir);
  }
  const state = {
    threads: [thread(), thread('outside', {projectId: 'outside'})],
    projection: {
      thread: {id: 'thread', projectId: 'allowed', interactionMode: 'default'},
      messages: [{id: 'answer-id', role: 'assistant', text: 'Exact answer.', streaming: false}],
      updatedAt: at,
    } as ThreadProjection,
  };
  const hit: string[] = [];
  const controls: {
    receiptAt?: string; beforeRead?: (path: string) => void; clock?: number;
    commandOutcome?: 'accepted' | 'rejected'; commandOutcomes?: Map<string,'accepted'|'rejected'>; beforeReceipt?: () => void;
  } = {};
  const dispatch = vi.fn(async (payload: Record<string, unknown>) => {
    if (payload.type === 'thread.interaction-mode.set') state.projection.thread.interactionMode = payload.interactionMode as 'plan' | 'default';
    if (payload.type === 'message.dispatch') {
      const dispatchMode = (payload.dispatchMode as {type?: string} | undefined)?.type;
      if (dispatchMode !== 'steer_active' && dispatchMode) recorded(payload, dispatchMode === 'queue_after_active' ? 'queued' : 'started');
    }
  });
  const client = createT3Client({ T3_TOKEN: 'fake-test-token', T3_PROJECTS: 'pinpoint', dataDir, ...extraEnv }, {
    cliFallback: false,
    steerConfirmationMs,
    now: () => controls.clock ?? Date.now(),
    commandOutcome: async (_thread, id) => controls.commandOutcomes?.get(id) ?? controls.commandOutcome,
    steerReceipt: async () => { controls.beforeReceipt?.(); return controls.receiptAt; },
    dispatchImpl: dispatch,
    fetchImpl: (async (url) => {
      const route = new URL(String(url)).pathname;
      hit.push(route);
      controls.beforeRead?.(route);
      if (route.endsWith('/shell')) {
        return Response.json({ ...state, projection: undefined, projects: [
          {id: 'allowed', title: 'pinpoint'},
          {id: 'outside', title: 'not-allowed'},
        ] });
      }
      if (/^\/api\/orchestration\/threads\/(?:thread|another)(?:\/bounded)?$/.test(route)) {
        const id = route.split('/')[4]!;
        return Response.json({projection: {...state.projection, thread: {...state.projection.thread, id}}});
      }
      return new Response(null, {status: 404});
    }) as typeof fetch,
  });
  const running = () => {
    state.threads[0] = thread('thread', {
      status: 'running', activeRunId: 'active', latestRunId: 'active', activityRunStartedAt: startedAt,
    });
    Object.assign(state.projection, {
      runs: [{
        id: 'active', status: 'running', activeAttemptId: 'attempt', providerThreadId: 'provider-thread',
        modelSelection: { instanceId: 'codex', model: 'active-model' },
      }],
      providerTurns: [{id: 'provider-turn', runAttemptId: 'attempt', status: 'running'}],
      providerThreads: [{id: 'provider-thread', providerSessionId: 'session'}],
      providerSessions: [{id: 'session', driver: 'codex', capabilities: {turns: {supportsActiveSteering: true}}}],
    });
  };
  function recorded(payload: Record<string, unknown>, mode: 'steered' | 'started' | 'queued', status = 'completed') {
    const messageId = String(payload.messageId);
    const runId = mode === 'steered' ? 'active' : `run:${messageId}`;
    state.projection.messages!.push({id: messageId, role: 'user', runId, text: String(payload.text)});
    if (mode !== 'steered') (state.projection.runs ??= []).push({id: runId, userMessageId: messageId, status: mode === 'queued' ? 'queued' : 'completed'});
    state.projection.turnItems = [{
      id: 'turn-item', type: 'user_message', messageId, runId, status,
      providerTurnId: mode === 'steered' ? 'provider-turn' : null,
      inputIntent: mode === 'steered' ? 'steer' : mode === 'started' ? 'turn_start' : 'queued_turn',
      startedAt: at, completedAt: at,
    }];
  }
  let seq = 0;
  return {
    state, hit, dispatch, client, running, recorded, controls,
    send: (id: string, input: Parameters<NonNullable<typeof client.threadMessage>>[1], device: string,
      key = `test-action-${++seq}`) => client.threadMessage!(id, input, device, key),
  };
}

const temp: string[] = [];
afterEach(() => {
  for (const p of temp.splice(0)) fs.rmSync(p, {recursive: true, force: true});
});
function http(client: ReturnType<typeof createT3Client>, live = true,
  sources?: ConstructorParameters<typeof PinpointService>[0]['sources'], dataDir?: string) {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-control-test-'));
  if (!dataDir) temp.push(dir);
  const env = readEnv({PINPOINT_MODE: 'live', PINPOINT_DATA_DIR: dir, SPLITTER_PROVIDER: 'fixture'});
  const decks = new DeckStore(dir);
  const reviews = new ReviewStore(dir);
  const service = new PinpointService({
    env, t3: client, t3Live: live, sources, telegram: new FakeTelegramNotifier(), voice: stubVoice,
    splitter: createNaiveSplitter(), decks, reviews,
    catchUpProvider: async () => [{threadRef: 'earlier', key: 'seen-key', line: 'Earlier: a finished update.'}],
  });
  return { app: createApp({service}), service, dir, decks, reviews };
}

async function confirmation(service: PinpointService, threadId: string, deviceId?: string) {
  const {sourceVersion,revision} = await service.getDraft(threadId,deviceId);
  return {sourceVersion,revision};
}

describe('T3 thread controls', () => {
  it('starts idle replies and queues running replies without auto steering even when a cached shell said idle', async () => {
    const h = harness();
    await h.client.listAttention(); // cache the idle shell
    const reply = {intent: 'reply', text: 'One'} as const;
    expect(await h.send('thread', reply, 'device', 'a')).toMatchObject({delivered: 't3', mode: 'started'});
    h.running();
    expect(await h.send('thread', {...reply, text: 'Two'}, 'device', 'b')).toMatchObject({mode: 'queued'});
    expect(h.dispatch.mock.calls.map(([payload]) => payload.dispatchMode)).toEqual([
      {type: 'start_immediately'}, {type: 'queue_after_active'},
    ]);
    expect(h.dispatch.mock.calls.every(([payload]) => !('deliveryIntent' in payload))).toBe(true);
  });

  const steer = {intent: 'steer', text: 'Change the heading', expectedRunId: 'active'} as const;

  it('sends exactly steer_active with the active model and reports steered only after provider receipt', async () => {
    const h = harness();
    h.running();
    h.dispatch.mockImplementationOnce(async (payload) => {
      h.recorded(payload, 'steered');
      h.controls.receiptAt = at;
    });
    expect(await h.send('thread', steer, 'device', 'new')).toMatchObject({mode: 'steered'});
    expect(h.dispatch.mock.calls[0]![0]).toMatchObject({
      dispatchMode: {type: 'steer_active', targetRunId: 'active'},
      modelSelection: {instanceId: 'codex', model: 'active-model'},
    });
    expect(h.dispatch.mock.calls[0]![0]).not.toHaveProperty('deliveryIntent');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('rejects a different active run, or a provider turn already finished in the projection', async () => {
    const h = harness();
    h.running();
    h.state.projection.providerTurns![0]!.status = 'completed';
    expect(await h.send('thread', steer, 'device', 'over')).toMatchObject({code: 'run_finished'});
    h.state.threads[0]!.activeRunId = 'new-run';
    expect(await h.send('thread', steer, 'device', 'moved')).toMatchObject({code: 'run_finished'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('rechecks the run just before sending, not only when the HTTP request arrives', async () => {
    const h = harness();
    h.running();
    let reads = 0;
    h.controls.beforeRead = (route) => {
      if (route.endsWith('/shell') && ++reads === 2) h.state.threads[0]!.activeRunId = null;
    };
    expect(await h.send('thread', steer, 'device')).toMatchObject({code: 'run_finished'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each(['started', 'queued'] as const)('reports %s when T3 changes placement after the last check', async (mode) => {
    const h = harness();
    h.running();
    h.dispatch.mockImplementationOnce(async (payload) => {
      // The command reached T3 after its target finished. T3, not Pinpoint,
      // puts the exact same message in a new run.
      h.state.projection.runs![0]!.status = 'completed';
      h.state.threads[0]!.activeRunId = mode === 'started' ? 'new-run' : null;
      h.recorded(payload, mode);
    });
    expect(await h.send('thread', steer, 'device')).toMatchObject({ok: true, mode});
    expect(h.dispatch.mock.calls[0]![0].dispatchMode).toEqual({type:'steer_active',targetRunId:'active'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not mistake a provider effect succeeding after moving the same message for a steer', async () => {
    const h = harness(350);
    h.running();
    h.dispatch.mockImplementationOnce(async (payload) => {
      h.recorded(payload, 'steered'); // optimistic T3 turn item
      setTimeout(() => {
        h.state.projection.messages = h.state.projection.messages!.filter((m) => m.id !== payload.messageId);
        h.recorded(payload, 'started'); // same ID, newly owned by the follow-up
        h.controls.receiptAt = at;
      }, 20);
    });
    expect(await h.send('thread', steer, 'device')).toMatchObject({ok:true, mode:'started'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not claim steered from a run ID or optimistic T3 item; same-key retry returns the original unknown mode', async () => {
    const h = harness();
    h.running();
    h.dispatch.mockImplementationOnce(async (payload) => h.recorded(payload, 'steered'));
    const first = await h.send('thread', steer, 'device', 'unconfirmed');
    expect(first).toEqual({ok:true,threadId:'thread',delivered:'t3'});
    h.controls.receiptAt = at; // later evidence must not alter the result of a replay
    h.state.threads[0]!.activeRunId = null;
    expect(await h.send('thread', steer, 'device', 'unconfirmed')).toEqual(first);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('a lost socket confirmation never causes a resend, even with no recorded message', async () => {
    const h = harness();
    h.running();
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed', 'socket closed after sending', true));
    const first = await h.send('thread', steer, 'device', 'uncertain');
    expect(first).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
    expect(await h.send('thread', steer, 'device', 'uncertain')).toEqual(first);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('persists an ambiguous keyed result across a desk restart without another T3 submission', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-steer-replay-'));
    temp.push(dir);
    const h = harness(35, dir);
    h.running();
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed', 'socket closed after sending', true));
    const first = await h.send('thread', steer, 'device', 'persisted');
    expect(first).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
    const restarted = harness(35, dir);
    restarted.running();
    expect(await restarted.send('thread', steer, 'device', 'persisted')).toEqual(first);
    expect(await restarted.send('thread', {...steer, text:'another instruction'}, 'device', 'persisted'))
      .toMatchObject({code:'changed'});
    expect(restarted.dispatch).not.toHaveBeenCalled();
    expect(restarted.hit.every((url) => url.endsWith('/shell'))).toBe(true);
  });

  it('uses T3 data to recover the result after a lost socket confirmation', async () => {
    const h = harness();
    h.running();
    h.dispatch.mockImplementationOnce(async (payload) => {
      h.recorded(payload, 'queued');
      throw new T3ClientError('send_failed', 'socket closed after sending', true);
    });
    expect(await h.send('thread', steer, 'device')).toMatchObject({ok:true,mode:'queued'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('an accepted steer with no message visible yet has no mode', async () => {
    const h = harness();
    h.running();
    const first = await h.send('thread', steer, 'device', 'not-visible');
    expect(first).toEqual({ok:true,threadId:'thread',delivered:'t3'});
    expect(await h.send('thread', steer, 'device', 'not-visible')).toEqual(first);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not restart a provider that lacks native active steering', async () => {
    const h = harness();
    h.running();
    h.state.projection.providerSessions![0]!.capabilities!.turns!.supportsActiveSteering = false;
    expect(await h.send('thread', steer, 'device')).toMatchObject({ok:false,code:'unsupported'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('waits for Claude to acknowledge the queued input in the existing provider turn', async () => {
    const h = harness(350);
    h.running();
    h.state.projection.providerSessions![0]!.driver = 'claude';
    h.dispatch.mockImplementationOnce(async (payload) => {
      h.recorded(payload, 'steered', 'pending');
      h.controls.receiptAt = at; // offer() succeeded, Claude has not read the input yet
      setTimeout(() => {
        const item = h.state.projection.turnItems![0]!;
        if ('status' in item) {
          item.status = 'completed';
          item.completedAt = new Date(Date.parse(at) + 42).toISOString();
        }
      }, 20);
    });
    expect(await h.send('thread', steer, 'device')).toMatchObject({ok:true,mode:'steered'});
    expect(h.hit.filter((path) => path.endsWith('/bounded')).length).toBeGreaterThan(1);
  });

  it('rejects a stale approval and uses the exact approval phrase for a current reply', async () => {
    const h = harness();
    expect(await h.send('thread', {intent: 'approve', expectedMessageId: 'old-answer', expectedSourceVersion:reviewHash('old-answer','Old.')}, 'device')).toMatchObject({code: 'changed'});
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(await h.send('thread', {intent: 'approve', expectedMessageId: 'answer-id', expectedSourceVersion:reviewHash('answer-id','Exact answer.'), text: 'Keep it small.'}, 'device')).toMatchObject({mode: 'started'});
    expect(h.dispatch.mock.calls[0]![0]).toMatchObject({
      text: 'Approved. Go ahead with the plan as written.\n\nKeep it small.',
      dispatchMode: {type: 'start_immediately'},
    });
    expect(h.dispatch.mock.calls[0]![0]).not.toHaveProperty('sourcePlanRef');
  });

  it('implements the exact active plan with a source reference only after leaving plan mode', async () => {
    const h = harness();
    h.state.projection.thread.interactionMode = 'plan';
    h.state.projection.plans = [{id: 'plan-current', status: 'active', kind: 'proposed_plan', markdown: '# Plan\n\n1. Read.'}];
    const input = {intent: 'approve', expectedMessageId: 'plan-current', expectedSourceVersion:reviewHash('plan-current','# Plan\n\n1. Read.'), text: 'Read only.'} as const;
    expect(await h.send('thread', input, 'device')).toMatchObject({mode: 'started'});
    expect(h.dispatch.mock.calls.map(([payload]) => payload)).toMatchObject([
      {type: 'thread.interaction-mode.set', interactionMode: 'default'},
      {type: 'message.dispatch', text: 'PLEASE IMPLEMENT THIS PLAN:\n# Plan\n\n1. Read.\n\nRead only.',
        dispatchMode: {type: 'start_immediately'}, sourcePlanRef: {threadId: 'thread', planId: 'plan-current'}},
    ]);
  });

  it('never dispatches a plan after it was revised during the mode switch', async () => {
    const h = harness();
    h.state.projection.thread.interactionMode = 'plan';
    h.state.projection.plans = [{id: 'plan', status: 'active', kind: 'proposed_plan', markdown: 'First.'}];
    h.dispatch.mockImplementationOnce(async () => {
      h.state.projection.thread.interactionMode = 'default';
      h.state.projection.plans![0]!.markdown = 'Changed.';
    });
    expect(await h.send('thread', {intent: 'approve', expectedMessageId: 'plan',
      expectedSourceVersion:reviewHash('plan','First.')}, 'device')).toMatchObject({error:'Plan mode may be off. Check T3.'});
    expect(h.dispatch.mock.calls.map(([p]) => p.type)).toEqual(['thread.interaction-mode.set']);
    expect(h.state.projection.thread.interactionMode).toBe('default');
  });

  it('uses the current final answer instead of an old plan or running commentary', async () => {
    const h = harness();
    h.state.projection.plans = [
      {id: 'old-plan', status: 'active', kind: 'proposed_plan', markdown: 'Old plan.'},
      {id: 'done-plan', status: 'completed', kind: 'proposed_plan', markdown: 'Done plan.'},
    ];
    h.state.projection.messages!.push({id: 'comment', role:'assistant', text:'Progress only.'});
    h.state.projection.visibleTurnItems = [
      {position: 3, visibility: 'local', item: {
        id: 'visible-comment', messageId: 'comment', type: 'assistant_message', phase: 'commentary', text: 'Progress only.',
      }},
    ];
    expect(await h.client.getSource('thread')).toMatchObject({kind: 'reply', sourceMessageId: 'answer-id', text: 'Exact answer.'});
    expect(await h.send('thread', {intent: 'approve', expectedMessageId: 'old-plan', expectedSourceVersion:reviewHash('old-plan','Old plan.')}, 'device')).toMatchObject({code: 'changed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('does not guess an unknown plan mode or respond to a command prompt', async () => {
    const h = harness();
    h.state.projection.thread.interactionMode = undefined;
    h.state.projection.plans = [{id: 'plan', status: 'active', kind: 'proposed_plan', markdown: 'Read.'}];
    expect(await h.send('thread', {intent: 'approve', expectedMessageId: 'plan', expectedSourceVersion:reviewHash('plan','Read.')}, 'device', 'a')).toMatchObject({code: 'unsupported'});
    h.state.projection.runtimeRequests = [{id: 'request', status: 'pending', kind: 'command'}];
    expect(await h.send('thread', {intent: 'approve', expectedMessageId: 'plan', expectedSourceVersion:reviewHash('plan','Read.')}, 'device', 'b')).toMatchObject({code: 'not_allowed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('blocks all verbs and the live read outside the allowlist before reading thread detail', async () => {
    const h = harness();
    for (const input of [
      {intent: 'reply', text: 'Hi'},
      {intent: 'steer', text: 'Hi', expectedRunId: 'run'},
      {intent: 'approve', expectedMessageId: 'message'},
    ] as const) {
      expect(await h.send('outside', input, 'device')).toMatchObject({code: 'not_allowed'});
    }
    await expect(h.client.threadLive!('outside')).rejects.toThrow(/allowed T3_PROJECTS/);
    expect(h.hit.every((route) => route.endsWith('/shell'))).toBe(true);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent and replayed requests without letting another payload reuse the key', async () => {
    const h = harness();
    const input = {intent: 'reply', text: 'Saved once'} as const;
    const results = await Promise.all([
      h.send('thread', input, 'device', 'gesture'), h.send('thread', input, 'device', 'gesture'),
    ]);
    expect(results).toEqual([{ok: true, threadId: 'thread', delivered: 't3', mode: 'started'}, results[0]]);
    expect(await h.send('thread', input, 'device', 'gesture')).toEqual(results[0]);
    expect(await h.send('thread', {...input, text:'Different'}, 'device', 'gesture')).toMatchObject({code: 'changed'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    const secondProcess = harness();
    await secondProcess.send('thread', input, 'device', 'gesture');
    expect(secondProcess.dispatch.mock.calls[0]![0].commandId).toBe(h.dispatch.mock.calls[0]![0].commandId);
    expect(secondProcess.dispatch.mock.calls[0]![0].messageId).toBe(h.dispatch.mock.calls[0]![0].messageId);
  });

  it('shows working once after attention, excluding it from the needs-you count and hiding child/private runs', async () => {
    const h = harness();
    h.running();
    h.state.threads[0]!.hasActionableProposedPlan = true; // old plan should not surface as a second row
    h.state.threads[0]!.latestVisibleMessage!.role = 'assistant';
    h.state.threads.push(
      thread('failed', {status: 'failed'}),
      thread('earlier', {settledAt: at}),
      thread('child', {status: 'running', lineage: {parentThreadId:'thread', relationshipToParent: 'subagent'}}),
    );
    h.state.threads[1]!.status = 'running';
    const { service } = http(h.client);
    const inbox = await service.listInbox();
    await service.stop();
    expect(inbox.items.map(({threadId}) => threadId)).toEqual(['failed', 'thread', 'catch-up']);
    expect(inbox.items[1]).toMatchObject({
      title: 'Real title', kind: 'working', runId: 'active', startedAt, summary: 'working 2 min',
    });
    expect(inbox.status).toMatchObject({needYou: 1, working: 1});
  });

  it('polls bounded visible assistant text, redacts secrets, and shares a read between callers', async () => {
    const h = harness();
    h.running();
    const entry = (type: string, text: string, visibility = 'local', runId = 'active') => ({
      position: 0, visibility, sourceThreadId: 'thread', item: {id: type, type, text, runId},
    });
    h.state.projection.visibleTurnItems = [
      entry('assistant_message', 'Old run', 'local', 'past'),
      entry('assistant_message', 'First\n**Second**\nThird'),
      entry('reasoning', 'secret private reasoning'),
      entry('command_execution', 'secret tool args'),
      entry('assistant_message', 'Bearer aazxcvbn123 and fake-test-token'),
      entry('assistant_message', 'Not visible', 'synthetic'),
    ];
    const {app} = http(h.client);
    const [r, s] = await Promise.all([app.request('/api/thread/thread/live'), app.request('/api/thread/thread/live')]);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(await s.json());
    expect(await (await app.request('/api/thread/thread/live')).json()).toMatchObject({
      state: 'working', runId: 'active', latestMessageId: 'answer-id',
      progress: ['Second', 'Third', 'Bearer [Pinpoint-hidden] and [Pinpoint-hidden]'],
    });
    expect(h.hit.filter((route) => route.endsWith('/bounded'))).toHaveLength(1);
  });

  it('validates UTF-16 notes at save, preview and send, sending the exact free sentence only', async () => {
    const h = harness();
    const {app} = http(h.client);
    const quote = '🚀 A sentence inside the output, including **markdown**.';
    const original = '# Result\n\n' + quote + '\n\nAn unrelated passage.';
    h.state.projection.messages![0]!.text = original;
    const start = original.indexOf(quote);
    const id = `s:${start}-${start + quote.length}`;
    const put = (q: string, version = 'answer-id') => app.request('/api/review/thread', {
      method: 'PUT', body: JSON.stringify({
        sourceMessageId: version, sourceVersion:reviewHash(version, original), notes: [{pointId: id, quote:q, verdict:'object', text:'Make this clearer'}],
      }),
    });
    const preview = () => app.request('/api/review/thread/preview', {method:'POST'});
    let revision: string | undefined;
    const send = () => app.request('/api/review/thread/send', {method:'POST',headers:{'Idempotency-Key':'exact-sentence'},
      body:JSON.stringify({sourceVersion:reviewHash('answer-id',original),revision})});
    expect((await put('Not exact')).status).toBe(409);
    expect((await put(quote, 'stale')).status).toBe(409);
    const saved = await put(quote);
    expect(saved.status).toBe(200);
    const receipt = await saved.json() as {notes: {quote: string}[]; revision: string};
    expect(receipt.notes[0]!.quote).toBe(quote);
    revision = receipt.revision;
    const composed = await (await preview()).json() as {message: string};
    expect(composed.message).toContain(`"${quote}" (under "Result", source offsets ${start}–${start+quote.length}) → Make this clearer.`);
    expect(composed.message).not.toMatch(/agreed|checked|reviewed .* all/i);
    expect(composed.message).not.toContain('An unrelated passage.');
    // Same sentence and offsets, but a different source version cannot inherit the note.
    h.state.projection.messages![0]!.id = 'answer-id-v2';
    expect((await preview()).status).toBe(409);
    expect((await send()).status).toBe(409);
    expect(h.dispatch).not.toHaveBeenCalled();
    h.state.projection.messages![0]!.id = 'answer-id';
    expect((await send()).status).toBe(200);
    expect(h.dispatch.mock.calls[0]![0].text).toBe(composed.message);
  });

  it('returns the unchanged complete final Markdown as sourceText even when the inbox shows working', async () => {
    const h = harness();
    h.running();
    const text = '# Full answer\r\n\r\n- First list item.\r\n- Another list item.\r\n\r\n```ts\r\n'
      + 'const row = "a";\r\n'.repeat(16_000) + '```\r\n\r\n| Check | Result |\r\n| --- | --- |\r\n| Last | PASS |\r\n';
    h.state.projection.messages![0]!.text = text;
    h.state.projection.messages!.push({id: 'not-final', role:'assistant', text:'Still going...', streaming: true});
    const {app, service} = http(h.client);
    const first = await app.request('/api/deck/thread');
    expect(first.status).toBe(202);
    await service.preload();
    const response = await app.request('/api/deck/thread');
    expect(response.status).toBe(200);
    const deck = await response.json() as Deck;
    expect(deck.sourceMessageId).toBe('answer-id');
    expect(deck.sourceText).toBe(text);
  });
});

const reviewHash = (id: string, text: string) =>
  createHash('sha256').update(JSON.stringify([id, text])).digest('hex');
const reviewedAnswer = {
  intent:'approve', expectedMessageId:'answer-id', expectedSourceVersion:reviewHash('answer-id','Exact answer.'),
} as const;

describe('deployment review reproductions', () => {
  it('2: refuses every warm desk read after the thread leaves the allowed project', async () => {
    const h = harness();
    const {app, service} = http(h.client);
    await service.preload();
    expect((await app.request('/api/deck/thread')).status).toBe(200);
    h.state.threads[0]!.projectId = 'outside';
    await expect(h.client.assertAllowedThread!('thread')).rejects.toThrow();
    for (const [route, method, body] of [
      ['deck/thread','GET',undefined], ['review/thread','GET',undefined],
      ['review/thread/preview','POST',undefined], ['ask/thread','POST','{"question":"what?"}'],
      ['phone/thread/p1','POST',undefined], ['thread/thread/live','GET',undefined],
    ] as const) {
      expect([403,404], route).toContain((await app.request('/api/'+route, {method,body})).status);
    }
  });

  it('2: a new service cannot read a saved draft from an inaccessible project', async () => {
    const h = harness();
    const {app, dir} = http(h.client);
    await new ReviewStore(dir).put({
      threadId:'outside', sourceMessageId:'private-id', seen:[], updatedAt:at,
      notes:[{pointId:'p1', verdict:'note', text:'Synthetic private note'}],
    });
    const response=await app.request('/api/review/outside');
    expect([403,404]).toContain(response.status);
    expect(await response.text()).not.toContain('Synthetic private note');
  });

  it('2: forks with parents cannot use Live or send, even in an allowed project', async () => {
    const h = harness();
    h.state.threads[0]!.lineage = {parentThreadId:'parent',relationshipToParent:'fork'};
    await expect(h.client.threadLive!('thread')).rejects.toThrow();
    expect(await h.send('thread',{intent:'reply',text:'No access'},'device','fork')).toMatchObject({code:'not_allowed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('2: stops confirming after archival and denies replay of the previously allowed result', async () => {
    const h = harness();
    h.running();
    h.dispatch.mockImplementationOnce(async (payload) => {
      h.recorded(payload, 'steered');
      h.controls.receiptAt = at;
      h.state.threads[0]!.archivedAt = at;
    });
    const steer = {intent:'steer',text:'No read after archive',expectedRunId:'active'} as const;
    const result = await h.send('thread',steer,'device','archive');
    expect(result).toEqual({ok:true,threadId:'thread',delivered:'t3'});
    expect(h.hit.filter(route => route.endsWith('/bounded'))).toHaveLength(0);
    expect(await h.send('thread',steer,'device','archive')).toMatchObject({code:'not_allowed'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('3: rejects an edited plan even though its ID did not change', async () => {
    const h = harness();
    h.state.projection.thread.interactionMode='plan';
    h.state.projection.plans=[{id:'plan',kind:'proposed_plan',status:'active',markdown:'Implement B.'}];
    expect(await h.send('thread',{
      intent:'approve',expectedMessageId:'plan',expectedSourceVersion:reviewHash('plan','Implement A.'),
    },'device','same-id')).toMatchObject({code:'changed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('3: cannot approve while busy or approve the same idle version twice, including after restart', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-approval-review-')); temp.push(dir);
    const h=harness(45,dir); h.running();
    expect((await h.send('thread',reviewedAnswer,'device','busy')).ok).toBe(false);
    expect(h.dispatch).not.toHaveBeenCalled();
    const desk=harness(45,dir);
    const results=await Promise.all([
      desk.send('thread',reviewedAnswer,'device','first'),
      desk.send('thread',reviewedAnswer,'device','second'),
    ]);
    expect(results.filter(r=>r.ok)).toHaveLength(1);
    const restarted=harness(45,dir);
    expect(await restarted.send('thread',reviewedAnswer,'different-device','third')).toMatchObject({ok:false,code:'changed'});
    expect(restarted.dispatch).not.toHaveBeenCalled();
  });

  it('3: leaves mode alone when the plan message definitely failed', async () => {
    const h=harness();
    h.state.projection.thread.interactionMode='plan';
    h.state.projection.plans=[{id:'plan',kind:'proposed_plan',status:'active',markdown:'Read only.'}];
    h.dispatch.mockImplementation(async (p)=>{
      if (p.type === 'message.dispatch') throw new T3ClientError('send_failed', 'Did not submit', false);
      h.state.projection.thread.interactionMode=p.interactionMode as 'plan'|'default';
    });
    const result=await h.send('thread',{
      intent:'approve',expectedMessageId:'plan',expectedSourceVersion:reviewHash('plan','Read only.'),
    },'device','definite');
    expect(result).toMatchObject({ok:false,error:'Plan mode may be off. Check T3.'});
    expect(h.state.projection.thread.interactionMode).toBe('default');
    expect(h.dispatch.mock.calls.map(([p])=>p.type)).toEqual(['thread.interaction-mode.set','message.dispatch']);
  });

  it('5: rejects a thread message without an idempotency key at the service boundary', async () => {
    const h=harness();
    const {service}=http(h.client);
    expect(await service.threadMessage('thread',{intent:'reply',text:'No key'})).toMatchObject({ok:false});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('5: restarts replay the saved reply and refuse a key reused on a different thread or for different text', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-send-review-')); temp.push(dir);
    const h=harness(45,dir);
    const input={intent:'reply',text:'Exact text.'} as const;
    const result=await h.send('thread',input,'device','repeat');
    expect(result).toMatchObject({ok:true,mode:'started'});
    const restarted=harness(45,dir); restarted.running();
    restarted.state.threads.push(thread('another'));
    expect(await restarted.send('thread',input,'device','repeat')).toEqual(result);
    expect(await restarted.send('thread',{...input,text:'Different text'},'device','repeat')).toMatchObject({code:'changed'});
    expect(await restarted.send('another',input,'device','repeat')).toMatchObject({code:'changed'});
    expect(restarted.dispatch).not.toHaveBeenCalled();
  });

  it('5: fixes existing receipt directory and file permissions instead of keeping the default readable mode', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-private-review-')); temp.push(dir);
    const h=harness(45,dir); h.running();
    const steer={intent:'steer',expectedRunId:'active',text:'Check modes.'} as const;
    const oldDir=path.join(dir,'steer-replays');
    fs.mkdirSync(oldDir,{mode:0o755});
    await h.send('thread',steer,'device','first');
    const oldFile=path.join(oldDir,'receipts.sqlite');
    fs.chmodSync(oldDir,0o755);
    const {DatabaseSync}=await import('node:sqlite');
    const db=new DatabaseSync(oldFile);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE permission_probe (x TEXT);');
      const existing=fs.readdirSync(oldDir);
      expect(existing).toContain('receipts.sqlite-wal');
      expect(existing).toContain('receipts.sqlite-shm');
      for (const name of existing) fs.chmodSync(path.join(oldDir,name),0o644);
      const restarted=harness(45,dir); restarted.running();
      await restarted.send('thread',steer,'device','second');
      expect(fs.statSync(oldDir).mode & 0o777).toBe(0o700);
      for (const name of existing) expect(fs.statSync(path.join(oldDir,name)).mode & 0o777).toBe(0o600);
    } finally { db.close(); }
  });

  it('7: masks exact configured secrets and stored connector tokens in live, working rows and reading text', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-redaction-review-')); temp.push(dir);
    const syntheticKey='SYNTH-CONNECTOR-API-437';
    const storedToken='SYNTH-STORED-OAUTH-821';
    fs.writeFileSync(path.join(dir,'google-token.json'),JSON.stringify({access_token:storedToken}));
    const h=harness(45,dir,{ANTHROPIC_API_KEY:syntheticKey});
    h.running();
    h.state.threads[0]!.title='Test '+syntheticKey;
    h.state.projection.visibleTurnItems=[{
      position:0,visibility:'local',item:{id:'progress',type:'assistant_message',runId:'active',text:'Progress: '+storedToken},
    }];
    h.state.projection.messages![0]!.text='A safe line. The configured value is '+storedToken+'. Next line.';
    const {app,service}=http(h.client);
    const live=await h.client.threadLive!('thread');
    expect(JSON.stringify(live)).not.toContain(syntheticKey);
    expect(JSON.stringify(live)).not.toContain(storedToken);
    expect(JSON.stringify(await service.listInbox())).not.toContain(syntheticKey);
    await app.request('/api/deck/thread');
    await service.preload();
    const result=await (await app.request('/api/deck/thread')).json() as Deck;
    expect(result.sourceText).not.toContain(storedToken);
    expect(result.sourceText?.indexOf('Next line.')).toBe(h.state.projection.messages![0]!.text.indexOf('Next line.'));
    expect(result.sourceVersion).toBe(reviewHash(result.sourceMessageId,result.sourceText!));
  });

  it('8: rejects half an emoji and part of a user-visible joined grapheme', () => {
    expect(() => requireSentence('🚀 complete.',{pointId:'s:0-1',quote:'🚀'[0]})).toThrow();
    expect(() => requireSentence('é complete.',{pointId:'s:0-1',quote:'e'})).toThrow();
  });

  it('8: repeated exact sentences name the selected occurrence and heading, with an explicit source version', () => {
    const text='## Start\nKeep it.\n\n## Verification\nKeep it.';
    const version=reviewHash('m',text);
    const start=text.lastIndexOf('Keep it.');
    const deck:Deck={threadId:'t',sourceMessageId:'m',sourceText:text,sourceVersion:version,
      title:'Doc',attention:'report',headline:'Doc',points:[],createdAt:at,splitter:'fixture'};
    const draft={threadId:'t',sourceMessageId:'m',sourceVersion:version,seen:[],updatedAt:at,
      notes:[{pointId:`s:${start}-${start+8}`,quote:'Keep it.',verdict:'object' as const,text:'Change this one.'}]};
    const result=composeReview(deck,draft);
    expect(result.message).toMatch(/2nd.*Verification/);
    expect(() => composeReview(deck,{...draft,sourceVersion:'old'})).toThrow(/changed/i);
  });
});

describe('deployment hardening edge cases', () => {
  it('fails closed on stored T3 data even if the live client is disconnected', async () => {
    const h = harness();
    const {app, dir} = http(h.client, false);
    await new ReviewStore(dir).put({
      threadId:'thread', sourceMessageId:'private-id', seen:[], updatedAt:at,
      notes:[{pointId:'p1', verdict:'note', text:'Synthetic private note'}],
    });
    expect((await app.request('/api/review/thread')).status).toBe(404);
  });

  it('rechecks access between the steer receipt and projection reads', async () => {
    const h=harness();
    h.running();
    h.dispatch.mockImplementationOnce(async (payload)=>{
      h.recorded(payload,'steered');
      h.controls.receiptAt=at;
      h.controls.beforeReceipt=()=>{ h.state.threads[0]!.archivedAt=at; };
    });
    const result=await h.send('thread',{intent:'steer',expectedRunId:'active',text:'Test scope handoff'},'d','revoked');
    expect(result).toEqual({ok:true,threadId:'thread',delivered:'t3'});
    expect(h.hit.some(route=>route.endsWith('/bounded'))).toBe(false);
  });

  it('does not serve cached catch-up text for a thread that just left scope', async () => {
    const h=harness();
    h.state.threads.push(thread('earlier',{settledAt:at}));
    const {app}=http(h.client);
    expect((await app.request('/api/deck/catch-up')).status).toBe(200);
    h.state.threads.find(t=>t.id==='earlier')!.archivedAt=at;
    await expect(h.client.assertAllowedThread!('earlier')).rejects.toThrow();
    expect((await app.request('/api/deck/catch-up')).status).toBe(404);
  });

  it('keeps offsets after masking and refuses an anchored note quoting the masked text', async () => {
    const synthetic='SYNTH-KEY-TO-MASK-420';
    const h=harness(45,undefined,{ANTHROPIC_API_KEY:synthetic});
    const {app,service}=http(h.client);
    const source='The key is '+synthetic+'. A safe sentence.';
    h.state.projection.messages![0]!.text=source;
    await service.preload();
    const r=await app.request('/api/deck/thread');
    expect(r.status).toBe(200);
    const deck=await r.json() as Deck;
    const visible=deck.sourceText!;
    expect(visible.length).toBe(source.length);
    const put=(start: number,end: number)=>app.request('/api/review/thread',{
      method:'PUT',body:JSON.stringify({
        sourceMessageId:deck.sourceMessageId,sourceVersion:deck.sourceVersion,
        notes:[{pointId:`s:${start}-${end}`,quote:visible.slice(start,end),verdict:'object',text:'Change this sentence.'}],
      }),
    });
    expect((await put(0,source.indexOf('.')+1)).status).toBe(409);
    expect((await put(source.indexOf('A safe sentence.'),source.length)).status).toBe(200);
  });

  it('does not let the old review-send path submit a plan without versioned approval', async () => {
    const h = harness();
    await expect(h.client.sendMessage('thread','PLEASE IMPLEMENT THIS PLAN:\nRead.',{sourcePlanId:'unversioned'}))
      .rejects.toThrow('Open the plan and use Approve.');
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('does not let an empty legacy review or phone shortcut approve an unversioned answer', async () => {
    const h=harness();
    const {app,service}=http(h.client);
    const r=await app.request('/api/review/thread/send',{method:'POST'});
    expect((await r.json() as {code:string}).code).toBe('client_update_required');
    const row=await service.inbox.lookupThread('thread');
    expect(row).toBeDefined();
    await expect(service.agreeAll(row!)).rejects.toMatchObject({code:'client_update_required'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('rechecks project scope when submitting a previously reviewed sentence', async () => {
    const h=harness();
    let reads=0;
    h.controls.beforeRead=(route)=>{
      if (route.endsWith('/shell') && ++reads===2) h.state.threads[0]!.projectId='outside';
    };
    await expect(h.client.sendMessage('thread','Change an exact sentence.',{
      expectedSource:{sourceMessageId:'answer-id',text:'Exact answer.'},
    })).rejects.toThrow('Thread is not allowed.');
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.hit.every(route=>route.endsWith('/shell'))).toBe(true);
  });

  it('requires the approval reading hash even for an unchanged assistant answer', async () => {
    const h=harness();
    expect(await h.send('thread',{intent:'approve',expectedMessageId:'answer-id'},'d','no-version'))
      .toMatchObject({ok:false,code:'changed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('leaves plan mode alone even with a durable rejection receipt for the message',async () => {
    const h=harness();
    h.state.projection.thread.interactionMode='plan';
    h.state.projection.plans=[{id:'plan',kind:'proposed_plan',status:'active',markdown:'Read only.'}];
    h.dispatch.mockImplementation(async (p)=>{
      if (p.type==='message.dispatch') throw new T3ClientError('send_failed','Socket response lost',true);
      if (p.interactionMode==='default') h.state.projection.thread.interactionMode=p.interactionMode as 'plan'|'default';
    });
    h.controls.commandOutcome='rejected'; // durable, command-scoped proof from T3
    const result=await h.send('thread',{
      intent:'approve', expectedMessageId:'plan',expectedSourceVersion:reviewHash('plan','Read only.'),
    },'d','rejected');
    expect(result).toMatchObject({ok:false,error:'Plan mode may be off. Check T3.'});
    expect(h.state.projection.thread.interactionMode).toBe('default');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it('does not restore plan mode when the send may have committed, and never sends again', async () => {
    const h=harness();
    h.state.projection.thread.interactionMode='plan';
    h.state.projection.plans=[{id:'plan',kind:'proposed_plan',status:'active',markdown:'Read only.'}];
    h.dispatch.mockImplementation(async (p)=>{
      if (p.type==='message.dispatch') throw new T3ClientError('send_failed','Socket response lost',true);
      h.state.projection.thread.interactionMode=p.interactionMode as 'plan'|'default';
    });
    const input={
      intent:'approve', expectedMessageId:'plan',expectedSourceVersion:reviewHash('plan','Read only.'),
    } as const;
    const result=await h.send('thread',input,'d','unknown');
    expect(result).toMatchObject({ok:false,error:'Send unconfirmed. Check T3.'});
    expect(await h.send('thread',input,'d','unknown')).toEqual(result);
    expect(await h.send('thread',input,'d','other-key')).toMatchObject({ok:false,code:'changed'});
    expect(h.state.projection.thread.interactionMode).toBe('default');
    expect(h.dispatch.mock.calls.map(([p])=>p.type)).toEqual(['thread.interaction-mode.set','message.dispatch']);
  });

  it('only one independent desk instance can claim an approval version even on different devices', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-parallel-approve-'));temp.push(dir);
    const a=harness(45,dir);
    const b=harness(45,dir);
    const results=await Promise.all([
      a.send('thread',reviewedAnswer,'device-a','key-a'), b.send('thread',reviewedAnswer,'device-b','key-b'),
    ]);
    expect(results.filter(r=>r.ok)).toHaveLength(1);
    expect(results.find(r=>!r.ok)).toMatchObject({code:'changed'});
    expect(a.dispatch.mock.calls.length+b.dispatch.mock.calls.length).toBe(1);
  });

  it('prunes expired results, retains uncertain sends throughout the retry window, and retains approved versions', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-retention-'));temp.push(dir);
    const h=harness(45,dir);
    const base=Date.now();
    h.controls.clock=base;
    const reply={intent:'reply',text:'SYNTHETIC-INSTRUCTION-MUST-NOT-BE-STORED'} as const;
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Socket response lost',true));
    const uncertain=await h.send('thread',reply,'device','timed');
    expect(uncertain.code).toBe('send_unconfirmed');
    expect((await h.send('thread',reviewedAnswer,'device','approved')).ok).toBe(true);
    h.controls.clock=base+MESSAGE_RECEIPT_TTL_MS-60_000;
    expect(await h.send('thread',reply,'device','timed')).toEqual(uncertain);
    h.controls.clock=base+MESSAGE_RECEIPT_TTL_MS+60_000;
    expect(await h.send('thread',reply,'device','timed')).toMatchObject({ok:false,error:expect.stringMatching(/expired/i)});
    expect(await h.send('thread',reviewedAnswer,'device','new-approval')).toMatchObject({ok:false,code:'changed'});
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    const {DatabaseSync}=await import('node:sqlite');
    const file=path.join(dir,'steer-replays','receipts.sqlite');
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM message_keys').get()?.n).toBe(3);
      expect(db.prepare('SELECT COUNT(*) AS n FROM message_results').get()?.n).toBe(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM approved_versions').get()?.n).toBe(1);
    }finally{db.close();}
    expect(fs.readFileSync(file,'utf8')).not.toContain(reply.text);
  });

  it('fails closed on a corrupt request store rather than submitting another message', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-corrupt-replay-'));temp.push(dir);
    fs.mkdirSync(path.join(dir,'steer-replays'),{mode:0o755});
    fs.writeFileSync(path.join(dir,'steer-replays','receipts.sqlite'),'not sqlite',{mode:0o644});
    const h=harness(45,dir);
    expect(await h.send('thread',{intent:'reply',text:'Not a safe send'},'d','corrupt'))
      .toMatchObject({ok:false,error:'Request records unavailable.'});
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(fs.statSync(path.join(dir,'steer-replays','receipts.sqlite')).mode & 0o777).toBe(0o600);
  });

  it('refuses a full result store with a clear error without sending', async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pinpoint-full-replay-'));temp.push(dir);
    const h=harness(45,dir);
    expect((await h.send('thread',{intent:'reply',text:'First'},'d','first')).ok).toBe(true);
    const {DatabaseSync}=await import('node:sqlite');
    const db=new DatabaseSync(path.join(dir,'steer-replays','receipts.sqlite'));
    try {
      db.prepare(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<19999)
        INSERT INTO message_results SELECT 'synthetic:'||x, '{}', ? FROM n`)
        .run(Date.now()+MESSAGE_RECEIPT_TTL_MS);
    }finally{db.close();}
    expect(await h.send('thread',{intent:'reply',text:'Must not ship'},'d','full'))
      .toMatchObject({ok:false,error:'Request records full. Nothing sent.'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('fingerprints the original text and all expected IDs received by HTTP', async () => {
    const h=harness();
    const {app}=http(h.client);
    const request=(text: string, expectedMessageId: string) => app.request('/api/thread/thread/message',{
      method:'POST',headers:{'Idempotency-Key':'input-hash'},
      body:JSON.stringify({intent:'reply',text,expectedMessageId}),
    });
    expect((await request('Exact raw. ', 'one')).status).toBe(200);
    expect((await request('Exact raw.', 'one')).status).toBe(409);
    expect((await request('Exact raw. ', 'different')).status).toBe(409);
    expect(h.dispatch.mock.calls[0]![0].text).toBe('Exact raw. ');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('refuses same-ID text changes even when the selected quote and offsets still match', async () => {
    const h=harness();
    const {app}=http(h.client);
    const old='First sentence. Old context.';
    h.state.projection.messages![0]!.text=old;
    const response=await app.request('/api/review/thread',{
      method:'PUT',body:JSON.stringify({
        sourceMessageId:'answer-id',sourceVersion:reviewHash('answer-id',old),
        notes:[{pointId:'s:0-15',quote:'First sentence.',verdict:'object',text:'Change only this.'}],
      }),
    });
    expect(response.status).toBe(200);
    h.state.projection.messages![0]!.text='First sentence. New context.';
    const peek=await app.request('/api/review/thread/preview',{method:'POST'});
    expect(peek.status).toBe(409);
    const {revision} = await response.json() as {revision:string};
    const send=await app.request('/api/review/thread/send',{method:'POST',headers:{'Idempotency-Key':'different-source'},
      body:JSON.stringify({sourceVersion:reviewHash('answer-id',old),revision})});
    expect(send.status).toBe(409);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe('second review regressions', () => {
  it('leaves mode alone and reserves approval after a lost mode acknowledgement', async () => {
    const h = harness();
    h.state.projection.thread.interactionMode = 'plan';
    h.state.projection.plans = [{id:'plan',kind:'proposed_plan',status:'active',markdown:'Read only.'}];
    h.dispatch.mockImplementationOnce(async () => {
      h.state.projection.thread.interactionMode = 'default';
      throw new T3ClientError('send_failed', 'Lost acknowledgement', true);
    });
    const input = {intent:'approve', expectedMessageId:'plan', expectedSourceVersion:reviewHash('plan','Read only.')} as const;
    const result = await h.send('thread', input, 'd', 'lost-mode');
    expect(result).toMatchObject({ok:false, error:'Plan mode may be off. Check T3.'});
    expect(await h.send('thread', input, 'd', 'lost-mode')).toEqual(result);
    expect(await h.send('thread', input, 'd', 'new-key')).toMatchObject({ok:false,code:'changed'});
    expect(h.state.projection.thread.interactionMode).toBe('default');
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(['reply','approve'] as const)('never reports a mode for acknowledgement alone: %s', async (intent) => {
    const h = harness();
    h.dispatch.mockResolvedValueOnce(undefined);
    const input = intent === 'reply' ? {intent,text:'Read only.'} : reviewedAnswer;
    const result = await h.send('thread', input, 'd', 'ack-no-record');
    expect(result).toEqual({ok:true,threadId:'thread',delivered:'t3'});
    h.recorded(h.dispatch.mock.calls[0]![0], 'started'); // proof arrived too late
    expect(await h.send('thread', input, 'd', 'ack-no-record')).toEqual(result);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('keeps an ordinary versioned point note but never previews or sends it on revised text', async () => {
    const h = harness();
    const {service} = http(h.client);
    await service.preload();
    const served = await service.getDeckHttp('thread');
    if (served.status !== 'ready') throw new Error('Missing deck');
    const pointId = served.deck.points[0]!.id;
    const saved = await service.putDraft('thread', {sourceVersion:served.deck.sourceVersion,notes:[{pointId,verdict:'object',text:'Change that.'}]});
    expect(saved.notes[0]!.quote).toBe(served.deck.points[0]!.quote);
    expect(saved.sourceVersion).toBe(served.deck.sourceVersion);
    expect((await service.preview('thread')).message).toContain('Exact answer.');
    h.state.projection.messages![0]!.text = 'Different answer.';
    await service.inbox.sourceForThread('thread', true);
    await expect(service.preview('thread')).rejects.toMatchObject({message:'Output changed. Review it again.'});
    await expect(service.send('thread',{requestKey:'review-test-send',sourceVersion:saved.sourceVersion,revision:saved.revision}))
      .rejects.toMatchObject({message:'Output changed. Review it again.'});
    expect((await service.getDraft('thread')).notes).toHaveLength(1);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('does not save an app echo in place of a real server edit', async () => {
    const h = harness();
    const {service} = http(h.client);
    await service.preload();
    const served = await service.getDeckHttp('thread');
    if (served.status !== 'ready') throw new Error('Missing deck');
    const pointId = served.deck.points[0]!.id;
    await service.putDraft('thread', {sourceVersion:served.deck.sourceVersion,notes:[{pointId,verdict:'note',after:'Client masked copy.'}]});
    expect((await service.getDraft('thread')).notes[0]?.after).toBeUndefined();
  });
});

describe('mode rollback and content guards', () => {
  it.each(['reply','approve'] as const)('reports the recorded placement, not the requested one: %s', async (intent) => {
    const h = harness();
    h.dispatch.mockImplementationOnce(async (payload) => h.recorded(payload, 'queued'));
    const input = intent === 'reply' ? {intent,text:'Read only.'} : reviewedAnswer;
    const result = await h.send('thread', input, 'd', 'queued-race');
    expect(h.dispatch.mock.calls[0]?.[0].dispatchMode).toEqual({type:'start_immediately'});
    expect(result).toMatchObject({mode:'queued'});
  });

  it('does not replay an old optimistic reply mode or send again', async () => {
    const h = harness();
    const input = {intent:'reply',text:'Read only.'} as const;
    const outcome = await h.send('thread', input, 'd', 'old-result');
    expect(outcome.mode).toBe('started');
    const {DatabaseSync} = await import('node:sqlite');
    const dir = temp.at(-1)!;
    const db = new DatabaseSync(path.join(dir, 'steer-replays', 'receipts.sqlite'));
    try { db.exec("UPDATE message_results SET result=json_remove(result, '$.placementChecked')"); }
    finally { db.close(); }
    const restarted = harness(45, dir);
    expect(await restarted.send('thread', input, 'd', 'old-result')).toEqual({ok:true,threadId:'thread',delivered:'t3'});
    expect(restarted.dispatch).not.toHaveBeenCalled();
  });

  it('refuses the same text version if the point layout was rebuilt', async () => {
    const h = harness();
    const {service, decks} = http(h.client);
    await service.preload();
    const first = await service.getDeckHttp('thread', 'old-device');
    if (first.status !== 'ready') throw new Error('Missing deck');
    const base = decks.getForThread('thread')!;
    decks.put({...base, createdAt: '2030-01-01T00:00:00Z'});
    expect((await service.getDeckHttp('thread', 'old-device')).status).toBe('ready');
    const note = {pointId:base.points[0]!.id,verdict:'note' as const,text:'Check this.'};
    await expect(service.putDraft('thread', {sourceVersion:first.deck.sourceVersion,notes:[note]}, 'old-device')).rejects.toMatchObject({
      message:'Output changed. Review it again.',
    });
    expect((await service.getDraft('thread')).notes).toHaveLength(0);
  });

  it('keeps an old on-disk note with no proof and blocks the whole review', async () => {
    const h = harness();
    const {service, reviews} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const note = {pointId:seen.deck.points[0]!.id,verdict:'note' as const,text:'Keep me.'};
    await reviews.put({
      threadId:'thread',sourceMessageId:seen.deck.sourceMessageId,notes:[note],seen:[],updatedAt:at,
    });
    await expect(service.preview('thread')).rejects.toThrow('Output changed. Review it again.');
    await expect(service.send('thread',{requestKey:'review-test-send',sourceVersion:seen.deck.sourceVersion,
      revision:(await service.getDraft('thread')).revision})).rejects.toThrow('Output changed. Review it again.');
    expect((await service.getDraft('thread')).notes).toEqual([note]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  function fakeSource(app: 'gmail' | 'notion', text: string, replacement?: string) {
    const id = `${app}:example`;
    const current = {sourceMessageId:'source-a',text,kind:'reply' as const,app};
    const edit = vi.fn<NonNullable<ReviewSource['edit']>>(async ({point,before}) => ({
      ok:true,pointId:point.id,before,after:replacement ?? 'The edited sentence.',method:'replace',
    }));
    const deliver = vi.fn<ReviewSource['deliver']>(async () => ({delivered:app}));
    const source: ReviewSource = {
      app,
      listAttention: async () => [{threadId:id,app,title:'Review item',project:app,attention:'report',updatedAt:at}],
      getSource: async () => ({app,source:{...current}}),
      edit,
      deliver,
    };
    return {source,current,id,edit,deliver};
  }

  it.each(['gmail','notion'] as const)('does not reattach a %s note when its quote still appears in revised output', async (app) => {
    const h = harness();
    const d = fakeSource(app, 'The original scope is clear. The other details are the same.');
    const {service} = http(h.client, true, [d.source]);
    await service.preload();
    const seen = await service.getDeckHttp(d.id);
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const note = {pointId:seen.deck.points[0]!.id,verdict:'object' as const,text:'Revisit that.'};
    const saved = await service.putDraft(d.id, {sourceVersion:seen.deck.sourceVersion,notes:[note]});
    const confirm = {sourceVersion:saved.sourceVersion,revision:saved.revision};
    d.current.text += ' New text follows.';
    await expect(service.preview(d.id)).rejects.toThrow('Output changed. Review it again.');
    if (app === 'gmail') {
      expect(await service.send(d.id,confirm)).toMatchObject({ok:false,code:'changed',error:'Draft changed. Review it again.'});
    } else {
      await expect(service.send(d.id,{requestKey:'notion-changed',...confirm})).rejects.toThrow('Output changed. Review it again.');
    }
    expect(d.deliver).not.toHaveBeenCalled();
    expect((await service.getDraft(d.id)).notes[0]).toMatchObject(note);
  });


  it('blocks every retry after only some Notion comments land, including changed batch content and restart', async () => {
    const h = harness();
    const d = fakeSource('notion', 'First point is here.\n\nSecond point is here.');
    const {service,dir} = http(h.client, true, [d.source]);
    await service.preload();
    const seen = await service.getDeckHttp(d.id);
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const notes = seen.deck.points.map((p) => ({pointId:p.id,verdict:'note' as const,text:`Comment ${p.id}.`}));
    expect(notes.length).toBeGreaterThan(1);
    const {sourceVersion} = seen.deck;
    const saved = await service.putDraft(d.id, {sourceVersion,notes});
    const options = {sourceVersion,revision:saved.revision,requestKey:'notion-first'};
    const posted: string[] = [];
    d.deliver.mockImplementationOnce(async (data) => {
      posted.push(data.draft.notes[0]!.pointId);
      return {delivered:'notion',error:'Second comment did not return.'};
    });
    const result = await service.send(d.id, options);
    expect(result).toMatchObject({ok:false,delivered:'notion',code:'send_unconfirmed',error:'Send unconfirmed. Check Notion.'});
    expect((await service.getDraft(d.id)).notes).toHaveLength(notes.length);
    const restarted = http(h.client, true, [d.source], dir).service;
    await restarted.preload();
    expect(await restarted.send(d.id, options)).toEqual(result);
    expect(await restarted.send(d.id, {...options,deviceId:'second',requestKey:'notion-second'})).toEqual(result);
    await restarted.getDeckHttp(d.id,'second');
    const edited = await restarted.putDraft(d.id, {sourceVersion,notes:notes.map((n) => ({...n,text:'Revised feedback.'}))},'second');
    expect(await restarted.send(d.id, {...options,deviceId:'second',revision:edited.revision,requestKey:'notion-third'})).toEqual(result);
    expect(d.deliver).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([notes[0]!.pointId]);
  });

  it('replays a successful Telegram review using the same key after the Notion item leaves attention', async () => {
    const h = harness();
    const d = fakeSource('notion','Review the ready page.');
    let visible = true;
    const list = d.source.listAttention;
    d.source.listAttention = () => visible ? list() : Promise.resolve([]);
    d.deliver.mockImplementationOnce(async () => { visible = false; return {delivered:'notion'}; });
    const {service,dir} = http(h.client,true,[d.source]);
    await service.preload();
    const seen = await service.getDeckHttp(d.id);
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const options = {sourceVersion:seen.deck.sourceVersion,requestKey:'tg:button'};
    await service.approve(d.id,options);
    const restarted = http(h.client,true,[d.source],dir).service;
    await restarted.approve(d.id,options);
    expect(d.deliver).toHaveBeenCalledTimes(1);
  });
  const secret = 'SYNTHETIC-CREDENTIAL-MASK-GMAIL-BL2';
  it('blocks Gmail edit and send if any part of the original draft was masked', async () => {
    const h = harness(45, undefined, {ANTHROPIC_API_KEY:secret});
    const d = fakeSource('gmail', `The first line can be edited. Keep ${secret} in the second line.`);
    const {service} = http(h.client, true, [d.source]);
    await service.preload();
    const seen = await service.getDeckHttp(d.id);
    if (seen.status !== 'ready') throw new Error('Missing deck');
    expect(seen.deck.sourceText).not.toContain(secret);
    const pointId = seen.deck.points[0]!.id;
    expect(await service.edit(d.id,pointId,'Say something else.',{sourceVersion:seen.deck.sourceVersion})).toMatchObject({ok:false,error:'Open this draft in Gmail.'});
    expect(await service.send(d.id,await confirmation(service,d.id))).toMatchObject({ok:false,error:'Open this draft in Gmail.'});
    expect(d.edit).not.toHaveBeenCalled();
    expect(d.deliver).not.toHaveBeenCalled();
  });

  it('keeps the real edit private, ignores the masked echo and never sends the masked edited draft', async () => {
    const h = harness(45, undefined, {ANTHROPIC_API_KEY:secret});
    const realEdit = `Edited sentence has ${secret}.`;
    const d = fakeSource('gmail','The original sentence is safe.',realEdit);
    const {service,dir} = http(h.client, true, [d.source]);
    await service.preload();
    const seen = await service.getDeckHttp(d.id);
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const pointId = seen.deck.points[0]!.id;
    const edited = await service.edit(d.id,pointId,'Change this sentence.',{sourceVersion:seen.deck.sourceVersion});
    expect(edited).toMatchObject({ok:true,after:'Edited sentence has [Pinpoint-hidden].'});
    await service.putDraft(d.id,{sourceVersion:seen.deck.sourceVersion,notes:[
      {pointId,verdict:'note',text:'Change this sentence.',after:edited.after},
    ]});
    expect((await new ReviewStore(dir).get(d.id))?.notes[0]?.after).toBe(realEdit);
    expect(await service.send(d.id,await confirmation(service,d.id))).toMatchObject({ok:false,error:'Open this draft in Gmail.'});
    expect(d.deliver).not.toHaveBeenCalled();
  });

  it('lets a Gmail author send literal three stars without treating them as a mask', async () => {
    const h = harness();
    const d = fakeSource('gmail','The divider is ***. The work is ready.');
    const {service} = http(h.client, true, [d.source]);
    await service.preload();
    await service.getDeckHttp(d.id);
    expect(await service.send(d.id,await confirmation(service,d.id))).toMatchObject({ok:true,delivered:'gmail'});
    expect(d.deliver.mock.calls[0]?.[0].source.text).toContain('***');
  });

  it('sends a Notion comment on clean text even when another block was masked', async () => {
    const h = harness(45, undefined, {ANTHROPIC_API_KEY:secret});
    const d = fakeSource('notion',`This line is clean.

Private data: ${secret}.`);
    const {service} = http(h.client, true, [d.source]);
    await service.preload();
    const seen = await service.getDeckHttp(d.id);
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const quote = 'This line is clean.';
    // This source double has no block data; ordinary point notes still carry the exact quote.
    const point = seen.deck.points.find((p) => p.quote === quote)!;
    expect(point).toBeDefined();
    await service.putDraft(d.id,{sourceVersion:seen.deck.sourceVersion,notes:[{pointId:point.id,verdict:'note',text:'Keep this.'}]});
    expect(await service.send(d.id,{requestKey:'notion-clean',...await confirmation(service,d.id)})).toMatchObject({ok:true,delivered:'notion'});
    expect(d.deliver.mock.calls[0]?.[0].draft.notes[0]?.quote).toBe(quote);
  });
  it('keeps the saved option answer when a same-label T3 choice changes value', async () => {
    const h = harness();
    h.state.projection.runtimeRequests = [{id:'question',kind:'user_input',status:'pending'}];
    const choices = [{label:'Option one',value:'one'}, {label:'Option two',value:'two'}];
    h.state.projection.turnItems = [{
      id:'prompt',type:'user_input_request',requestId:'question',
      questions:[{id:'choice',question:'Which option should I use?',options:choices}],
    }];
    const {service} = http(h.client);
    await service.preload();
    const heard = await service.getDeckHttp('thread');
    if (heard.status !== 'ready') throw new Error('Missing deck');
    const point = heard.deck.points.find((p) => p.questionId === 'choice')!;
    const answer = {pointId:point.id, verdict:'answer' as const, option:'Option two'};
    const saved = await service.putDraft('thread', {sourceVersion:heard.deck.sourceVersion,notes:[answer]});
    expect((await service.preview('thread')).message).toContain('Option two');
    choices[1]!.value = 'different-value';
    await expect(service.preview('thread')).rejects.toThrow('Output changed. Review it again.');
    await expect(service.send('thread',{requestKey:'review-test-send',sourceVersion:saved.sourceVersion,revision:saved.revision}))
      .rejects.toThrow('Output changed. Review it again.');
    expect((await service.getDraft('thread')).notes[0]).toMatchObject(answer);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('never puts the recognizably masked display copy in a review note or T3 reply', async () => {
    const h = harness(45, undefined, {ANTHROPIC_API_KEY:secret});
    const {service} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const masked = '[Pinpoint-hidden]';
    await expect(service.putDraft('thread', {
      sourceVersion:seen.deck.sourceVersion, notes:[{pointId:seen.deck.points[0]!.id,verdict:'note',text:masked}],
    })).rejects.toMatchObject({code:'not_allowed'});
    expect((await service.getDraft('thread')).notes).toHaveLength(0);
    expect(await service.threadMessage('thread',{intent:'reply',text:masked},'d','display-echo'))
      .toMatchObject({ok:false,code:'not_allowed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

});

describe('final review blockers', () => {
  it('never overwrites a newer user mode choice even if the later approval send definitely failed', async () => {
    const h = harness();
    h.state.projection.thread.interactionMode = 'plan';
    h.state.projection.plans = [{id:'plan',kind:'proposed_plan',status:'active',markdown:'Read only.'}];
    h.dispatch.mockImplementationOnce(async () => { h.state.projection.thread.interactionMode = 'default'; });
    h.dispatch.mockImplementationOnce(async () => {
      // The user chose and then left plan mode themselves; the visible mode is
      // default again but that choice no longer belongs to this request.
      h.state.projection.thread.interactionMode = 'default';
      throw new T3ClientError('send_failed','Not submitted',false);
    });
    const result = await h.send('thread',{intent:'approve',expectedMessageId:'plan',
      expectedSourceVersion:reviewHash('plan','Read only.')},'d','own-mode-race');
    expect(result).toMatchObject({ok:false,error:'Plan mode may be off. Check T3.'});
    expect(h.state.projection.thread.interactionMode).toBe('default');
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it('rejects all of a versionless save even when the point already has a current note', async () => {
    const h = harness();
    const {service} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread','current-reader');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const pointId = seen.deck.points[0]!.id;
    await service.putDraft('thread',{sourceVersion:seen.deck.sourceVersion,
      notes:[{pointId,verdict:'object',text:'Current version.'}]},'current-reader');
    const before = await service.getDraft('thread');
    await expect(service.putDraft('thread',{
      notes:[{pointId,verdict:'object',text:'Different older view.'}],
    },'old-reader')).rejects.toMatchObject({code:'client_update_required',message:'Update Pinpoint on your glasses'});
    expect(await service.getDraft('thread')).toEqual(before);
  });


  it('keeps the entire saved draft when one note in a new batch cannot be checked', async () => {
    const h = harness();
    const {service} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const {sourceVersion} = seen.deck;
    const note = {pointId:seen.deck.points[0]!.id,verdict:'note' as const,text:'Keep the original.'};
    const original = await service.putDraft('thread',{sourceVersion,notes:[note]});
    await expect(service.putDraft('thread',{sourceVersion,notes:[
      {...note,text:'New valid words.'},
      {pointId:'p999',verdict:'object',text:'No such matching point.'},
    ]})).rejects.toMatchObject({code:'changed'});
    expect(await service.getDraft('thread')).toEqual(original);
  });

  it('does not retry a T3 review that answered a question before a later comment was rejected', async () => {
    const h = harness();
    h.state.projection.runtimeRequests = [{id:'question',kind:'user_input',status:'pending'}];
    h.state.projection.turnItems = [{
      id:'prompt',type:'user_input_request',requestId:'question',
      questions:[{id:'choice',question:'Which option should I use?',options:[
        {label:'Option one',value:'one'}, {label:'Option two',value:'two'},
      ]}],
    }];
    const {service} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const point = seen.deck.points.find((p) => p.questionId === 'choice')!;
    const sourceVersion = seen.deck.sourceVersion;
    const saved = await service.putDraft('thread',{sourceVersion,notes:[
      {pointId:point.id,verdict:'note',text:'Option two'},
    ]});
    h.dispatch.mockResolvedValueOnce(undefined);
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Comment not submitted',false));
    const confirm = {sourceVersion,revision:saved.revision,requestKey:'question-and-comment'};
    const first = await service.send('thread',confirm);
    expect(first).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
    expect(await service.send('thread',{...confirm,requestKey:'question-and-comment-again'})).toEqual(first);
    expect(h.dispatch.mock.calls.map(([p])=>p.type)).toEqual(['runtime-request.respond','message.dispatch']);
  });
  it('returns unconfirmed when a T3 review loses the reply, and never submits again', async () => {
    const h = harness();
    const {app,service} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread','first');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const {sourceVersion} = seen.deck;
    const saved = await service.putDraft('thread',{sourceVersion,notes:[{
      pointId:seen.deck.points[0]!.id,verdict:'object',text:'Keep this note.',
    }]},'first');
    const first = {deviceId:'first',requestKey:'review-first',sourceVersion,revision:saved.revision};
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Lost reply',true));
    const result = await service.send('thread',first);
    expect(result).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
    expect(await service.send('thread',first)).toEqual(result);
    const replay = await app.request('/api/review/thread/send',{
      method:'POST',headers:{'Idempotency-Key':first.requestKey},body:JSON.stringify({sourceVersion,revision:saved.revision}),
    });
    expect(await replay.json()).toEqual(result);
    expect(await service.send('thread',{...first,deviceId:'second',requestKey:'review-second'})).toEqual(result);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('reports lost thread dispatch acknowledgement with the unconfirmed code, not as an ordinary failure', async () => {
    const h = harness();
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Lost reply',true));
    expect(await h.send('thread',{intent:'reply',text:'Keep this note.'},'d','lost-reply-code')).toMatchObject({
      ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.',
    });
  });
  it('requires a version on old-client edits and Telegram answers before saving anything', async () => {
    const h = harness();
    const {service} = http(h.client);
    const edited = await service.edit('thread','p1','Legacy instruction.');
    expect(edited).toMatchObject({ok:false,code:'client_update_required',error:'Update Pinpoint on your glasses'});
    await expect(service.answer('thread','p1','Option one',{requestKey:'tg:old-client'}))
      .rejects.toMatchObject({code:'client_update_required',message:'Update Pinpoint on your glasses'});
    expect((await service.getDraft('thread')).notes).toHaveLength(0);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  async function prepared() {
    const h = harness();
    const {service,dir} = http(h.client);
    await service.preload();
    const seen = await service.getDeckHttp('thread');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const {sourceVersion} = seen.deck;
    const saved = await service.putDraft('thread',{sourceVersion,notes:[{
      pointId:seen.deck.points[0]!.id,verdict:'object',text:'This exact comment should not repeat.',
    }]});
    return {h,service,dir,saved,options:{sourceVersion,revision:saved.revision,requestKey:'live-review'}};
  }

  it('keeps the reservation if the desk exits immediately after saving it', async () => {
    const {h,service,dir,saved,options} = await prepared();
    const realClaim = MessageJournal.prototype.claimReview;
    const crash = vi.spyOn(MessageJournal.prototype,'claimReview').mockImplementationOnce(function (
      this: MessageJournal, ...args: Parameters<typeof realClaim>
    ) {
      realClaim.apply(this,args);
      throw new Error('Simulated termination after journal commit');
    });
    try { await service.send('thread',options); } finally { crash.mockRestore(); }
    expect(h.dispatch).not.toHaveBeenCalled();
    const restarted = http(h.client,true,undefined,dir).service;
    const result = {ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'};
    expect(await restarted.send('thread',options)).toMatchObject(result);
    expect(await restarted.send('thread',{...options,deviceId:'new-device',requestKey:'new-key'})).toMatchObject(result);
    expect(await restarted.getDraft('thread')).toEqual(saved);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(dir,'steer-replays','receipts.sqlite'),'utf8')).not.toContain(saved.notes[0]!.text);
  });

  it('recovers a review from its recorded T3 message after a lost reply', async () => {
    const {h,service,dir,options} = await prepared();
    h.dispatch.mockImplementationOnce(async (command) => {
      h.recorded(command,'started');
      throw new T3ClientError('send_failed','Lost reply',true);
    });
    expect(await service.send('thread',options)).toMatchObject({ok:true,delivered:'t3'});
    expect((await service.getDraft('thread')).notes).toHaveLength(0);
    h.state.threads[0]!.latestVisibleMessage = null; // no attention row after completion
    const restarted = http(h.client,true,undefined,dir).service;
    expect(await restarted.send('thread',{...options,deviceId:'new-device'})).toMatchObject({ok:true,delivered:'t3'});
    expect(await restarted.send('thread',{...options,revision:'not-the-confirmed-revision'})).toMatchObject({ok:false,code:'changed'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('allows a new review action only when T3 proves the original did not commit', async () => {
    const {h,service,options} = await prepared();
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Rejected before commit',true));
    h.controls.commandOutcome = 'rejected';
    const first = await service.send('thread',options);
    expect(first).toMatchObject({ok:false,code:'failed'});
    expect(await service.send('thread',options)).toEqual(first);
    expect(await service.send('thread',{...options,requestKey:'new-review'})).toMatchObject({ok:true,delivered:'t3'});
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });


  it('does not send twice when a second device confirms while the first send is in flight', async () => {
    const {h,service,options} = await prepared();
    let entered!: () => void;
    let resume!: () => void;
    const dispatching = new Promise<void>((resolve) => { entered = resolve; });
    const continueSend = new Promise<void>((resolve) => { resume = resolve; });
    h.dispatch.mockImplementationOnce(async () => { entered(); await continueSend; });
    const first = service.send('thread',options);
    await dispatching;
    const identical = service.send('thread',options);
    const other = {...options,deviceId:'another',requestKey:'another-action'};
    try {
      const pending = await service.send('thread',other);
      expect(pending).toMatchObject({ok:false,code:'send_unconfirmed'});
    } finally { resume(); }
    const accepted = await first;
    expect(accepted.ok).toBe(true);
    expect(await identical).toEqual(accepted);
    expect(await service.send('thread',other)).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not send a newer draft under an older confirmation for the same source text', async () => {
    const {h,service,saved,options} = await prepared();
    const updated = await service.putDraft('thread',{sourceVersion:options.sourceVersion,
      notes:saved.notes.map((n)=>({...n,text:'Another device changed the words.'}))});
    expect(updated.revision).not.toBe(options.revision);
    await expect(service.send('thread',options)).rejects.toMatchObject({code:'changed'});
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('never falls back to another Notion comment target after a response is lost', async () => {
    const h = harness();
    const page = {id:'page',url:'https://example.invalid/review',title:'Review',updatedAt:at,
      blocks:[{id:'block',text:'This is a grounded point.'}]};
    const commentOnBlock = vi.fn(async () => { throw new Error('Connection lost after posting'); });
    const commentOnPage = vi.fn(async () => {});
    const setReviewStatus = vi.fn(async () => {});
    const source = new NotionReviewSource({notion:{
      listReviewPages:async () => [page], getReviewPage:async () => page,
      commentOnBlock, commentOnPage, setReviewStatus,
    }});
    const {service} = http(h.client,true,[source]);
    await service.preload();
    const seen = await service.getDeckHttp('notion:page');
    if (seen.status !== 'ready') throw new Error('Missing deck');
    const draft = await service.putDraft('notion:page',{sourceVersion:seen.deck.sourceVersion,
      notes:[{pointId:seen.deck.points[0]!.id,verdict:'note',text:'Check this.'}]});
    const send = {requestKey:'notion-ambiguous-block',sourceVersion:draft.sourceVersion,revision:draft.revision};
    const result = await service.send('notion:page',send);
    expect(result).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(await service.send('notion:page',send)).toEqual(result);
    expect(commentOnBlock).toHaveBeenCalledTimes(1);
    expect(commentOnPage).not.toHaveBeenCalled();
  });

  it('does not retry an ambiguous HTTP 5xx response to a Notion comment', async () => {
    const fetchImpl = vi.fn(async () => Response.json({code:'internal_server_error'},{status:500}));
    const notion = new NotionConnector({token:'fake-notion-review-test',fetchImpl,retryDelay:0});
    await expect(reviewDispatch.run({
      threadId:'notion:page',source:{sourceMessageId:'version',text:'Fixture.',kind:'reply'},writes:0,
    }, () => notion.commentOnBlock('block','Check this.'))).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

});

describe('question identity and confirmed review revisions', () => {
  function question(h: ReturnType<typeof harness>, id = 'confirm-question') {
    const choices = [{label:'Option one',value:'provider-one'}, {label:'Option two',value:'provider-two'}];
    h.state.projection.runtimeRequests = [{id,kind:'user_input',status:'pending'}];
    h.state.projection.turnItems = [{
      id:'prompt',type:'user_input_request',requestId:id,
      questions:[{id:'choice',question:'Which choice should I use?',options:choices}],
    }];
  }

  it('guards the exact pending T3 request across glasses, Telegram, a changed answer, and restart', async () => {
    const h = harness();
    question(h);
    const {app,service,dir} = http(h.client);
    await service.preload();
    const read = await service.getDeckHttp('thread');
    if (read.status !== 'ready') throw new Error('Missing deck');
    const sourceVersion = read.deck.sourceVersion!;
    const point = read.deck.points.find(p => p.questionId === 'choice')!;
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Lost acknowledgement',true));
    const first = await (await app.request('/api/review/thread/send',{
      method:'POST',headers:{'Idempotency-Key':'glasses-default'},
      body:JSON.stringify(await confirmation(service,'thread')),
    })).json();
    const uncertain = {ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'};
    expect(first).toMatchObject(uncertain);
    await expect(service.answer('thread',point.id,'Option one',{requestKey:'tg:explicit-same',sourceVersion}))
      .rejects.toMatchObject({code:'send_unconfirmed',message:uncertain.error});
    await expect(h.client.answerQuestion('thread','confirm-question',{choice:'provider-two'}))
      .rejects.toThrow('Answer from a confirmed review.');
    const desk = http(h.client,true,undefined,dir).service;
    await desk.preload();
    await desk.getDeckHttp('thread','B');
    const explicit = await desk.putDraft('thread',{sourceVersion,notes:[
      {pointId:point.id,verdict:'answer',option:'Option one',text:'Different words ignored by the answer.'},
    ]},'B');
    expect(await desk.send('thread',{requestKey:'B-same-answer-extra-text',deviceId:'B',
      sourceVersion,revision:explicit.revision})).toMatchObject(uncertain);
    const saved = await desk.putDraft('thread',{sourceVersion,notes:[
      {pointId:point.id,verdict:'answer',option:'Option two',text:'Wardrobe text that T3 ignores for this answer.'},
    ]},'B');
    expect(await desk.send('thread',{requestKey:'B-different-option',deviceId:'B',sourceVersion,revision:saved.revision}))
      .toMatchObject(uncertain);
    expect(h.dispatch.mock.calls).toHaveLength(1);
    expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({type:'runtime-request.respond',answers:{choice:'provider-one'}});

    // The request identity, not the answer wording or prompt text, changes.
    question(h,'next-confirm-question');
    const confirmNew = await desk.getDraft('thread','B');
    expect(await desk.send('thread',{requestKey:'B-old-saved-still-present',
      sourceVersion:confirmNew.sourceVersion,revision:confirmNew.revision}).catch((e:unknown)=>(e as {code:string}).code))
      .toBe('changed');
    await desk.inbox.sourceForThread('thread',true);
    await desk.putDraft('thread',{sourceVersion:reviewHash('next-confirm-question','Which choice should I use?'),notes:[]},'B');
    expect(await desk.send('thread',{requestKey:'B-new-question',deviceId:'B',...await confirmation(desk,'thread','B')}))
      .toMatchObject({ok:true});
    expect(h.dispatch.mock.calls.map(([p])=>p.requestId)).toEqual(['confirm-question','next-confirm-question']);
  });

  it('lets a distinct attempt through only with a durable rejection and the same pending question', async () => {
    const h = harness();
    question(h);
    const {service,dir} = http(h.client);
    await service.preload();
    h.dispatch.mockRejectedValueOnce(new T3ClientError('send_failed','Lost acknowledgement',true));
    const reviewed = await confirmation(service,'thread');
    const first = await service.send('thread',{requestKey:'unclear',...reviewed});
    expect(first).toMatchObject({ok:false,code:'send_unconfirmed'});
    const restarted = http(h.client,true,undefined,dir).service;
    h.controls.commandOutcomes = new Map([['other-command','rejected']]);
    expect(await restarted.send('thread',{requestKey:'proof-for-wrong-command',...reviewed}))
      .toMatchObject({ok:false,code:'send_unconfirmed'});
    h.controls.commandOutcomes.set(String(h.dispatch.mock.calls[0]?.[0].commandId),'rejected');
    expect(await restarted.send('thread',{requestKey:'same-pending-after-proof',...reviewed})).toMatchObject({ok:true});
    expect(await restarted.send('thread',{requestKey:'unclear',...reviewed})).toEqual(first);
    expect(h.dispatch).toHaveBeenCalledTimes(2);
  });

  it('does not free a question on rejection if the exact request is no longer waiting', async () => {
    const h = harness();
    question(h);
    const {service} = http(h.client);
    const reviewed = await confirmation(service,'thread');
    h.dispatch.mockImplementationOnce(async () => {
      h.controls.commandOutcome = 'rejected';
      h.state.projection.runtimeRequests![0]!.status = 'resolved';
      throw new T3ClientError('send_failed','Lost acknowledgement',true);
    });
    const first = await service.send('thread',{requestKey:'resolved-between-reads',...reviewed});
    expect(first).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(await service.send('thread',{requestKey:'resolved-between-reads',...reviewed})).toEqual(first);
    await expect(service.send('thread',{requestKey:'request-already-resolved',...reviewed}))
      .rejects.toMatchObject({code:'changed'});
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });

  it('reserves a pending request before the first send and blocks a concurrent phone answer', async () => {
    const h = harness();
    question(h);
    const {service} = http(h.client);
    await service.preload();
    const read = await service.getDeckHttp('thread');
    if (read.status !== 'ready') throw new Error('Missing deck');
    const point = read.deck.points.find(p => p.questionId === 'choice')!;
    const reviewed = await confirmation(service,'thread');
    let firstEntered!: () => void;
    let resume!: () => void;
    const starting = new Promise<void>(r=>{firstEntered=r;});
    const ending = new Promise<void>(r=>{resume=r;});
    h.dispatch.mockImplementationOnce(async () => {firstEntered();await ending;});
    const first = service.send('thread',{requestKey:'concurrent-glasses',...reviewed});
    await starting;
    try {
      await expect(service.answer('thread',point.id,'Option two',{requestKey:'tg:concurrent',sourceVersion:reviewed.sourceVersion}))
        .rejects.toMatchObject({code:'send_unconfirmed'});
      expect(h.dispatch).toHaveBeenCalledTimes(1);
    } finally { resume(); await first; }
  });

  it('treats a phone choice as a separate versioned review and keeps unrelated saved words', async () => {
    const h = harness();
    question(h);
    const {service} = http(h.client);
    await service.preload();
    const read = await service.getDeckHttp('thread');
    if (read.status !== 'ready') throw new Error('Missing deck');
    const point = read.deck.points.find(p => p.questionId === 'choice')!;
    const sourceVersion = read.deck.sourceVersion;
    const saved = await service.putDraft('thread',{sourceVersion,notes:[
      {pointId:point.id,verdict:'note',text:'Unsaved on the phone. Do not send these words.'},
    ]});
    await service.answer('thread',point.id,'Option two',{requestKey:'tg:separate',sourceVersion});
    expect(h.dispatch.mock.calls).toHaveLength(1);
    expect(h.dispatch.mock.calls[0]?.[0]).toMatchObject({type:'runtime-request.respond',answers:{choice:'provider-two'}});
    expect(await service.getDraft('thread')).toEqual(saved);
  });

  it.each(['old revision','no revision','source version only'] as const)(
    'does not send device B words with device A confirmation: %s',
    async (scenario) => {
      const h = harness();
      const {service} = http(h.client);
      await service.preload();
      const read = await service.getDeckHttp('thread','A');
      await service.getDeckHttp('thread','B');
      if (read.status !== 'ready') throw new Error('Missing deck');
      const sourceVersion = read.deck.sourceVersion!;
      const point = read.deck.points[0]!;
      const first = await service.putDraft('thread',{sourceVersion,notes:[{
        pointId:point.id,verdict:'object',text:'A requested change.',
      }]},'A');
      const second = await service.putDraft('thread',{sourceVersion,notes:[{
        pointId:point.id,verdict:'object',text:'Different change from B.',
      }]},'B');
      expect(second.revision).not.toBe(first.revision);
      const result = await service.send('thread',{requestKey:'send-device-A',deviceId:'A',
        ...(scenario === 'no revision' ? {} : {sourceVersion}),
        ...(scenario === 'old revision' ? {revision:first.revision} : {}),
      }).catch((error:unknown) => ({ok:false,code:(error as {code:string}).code,error:(error as Error).message}));
      expect(result).toMatchObject({ok:false,
        ...(scenario === 'old revision' ? {code:'changed',error:'Output changed. Review it again.'} :
          {code:'client_update_required',error:'Update Pinpoint on your glasses'}),
      });
      expect(h.dispatch).not.toHaveBeenCalled();
      expect((await service.getDraft('thread')).revision).toBe(second.revision);
    },
  );

  it('refuses a save that races a send of an empty review', async () => {
    const h = harness();
    question(h);
    const {service} = http(h.client);
    await service.preload();
    const read = await service.getDeckHttp('thread','B');
    if (read.status !== 'ready') throw new Error('Missing deck');
    const sourceVersion = read.deck.sourceVersion!;
    const point = read.deck.points.find(p => p.questionId === 'choice')!;
    let started!: () => void;
    let resume!: () => void;
    const provider = new Promise<void>(r => {started=r;});
    const blocked = new Promise<void>(r => {resume=r;});
    h.dispatch.mockImplementationOnce(async () => {started(); await blocked;});
    const sending = service.send('thread',{requestKey:'empty-send',...await confirmation(service,'thread')});
    await provider;
    try {
      await expect(service.putDraft('thread',{sourceVersion,notes:[{
        pointId:point.id,verdict:'answer',option:'Option two',
      }]},'B')).rejects.toMatchObject({code:'changed'});
    } finally { resume(); await sending; }
    expect(h.dispatch.mock.calls[0]?.[0].answers).toEqual({choice:'provider-one'});
  });
});

describe('raw review save validation', () => {
  it.each(['invalid first','invalid last'] as const)('rejects the whole duplicate-point save: %s', async (order) => {
    const h = harness();
    const {service,app} = http(h.client);
    await service.preload();
    const read = await service.getDeckHttp('thread');
    if (read.status !== 'ready') throw new Error('Missing deck');
    const {sourceVersion,sourceMessageId} = read.deck;
    const point = read.deck.points[0]!;
    const original = await service.putDraft('thread',{sourceVersion,notes:[
      {pointId:point.id,verdict:'note',text:'Keep these original words.'},
    ]});
    const valid = {pointId:point.id,quote:point.quote,verdict:'note',text:'New words.'};
    const invalid = {...valid,quote:'A different sentence.'};
    const result = await app.request('/api/review/thread',{method:'PUT',body:JSON.stringify({
      sourceVersion,sourceMessageId,notes:order === 'invalid first' ? [invalid,valid] : [valid,invalid],
    })});
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({code:'bad_request'});
    expect(await service.getDraft('thread')).toEqual(original);
  });
});

describe('empty review confirmations and verified Gmail edits', () => {
  function external(app: 'gmail'|'notion', editDelay?: (text:string) => Promise<void>) {
    const id = app + ':fixture';
    const text = 'The handoff is set for five.';
    const source = {sourceMessageId:'external-version',kind:'reply' as const,text,app};
    const deliver = vi.fn<ReviewSource['deliver']>(async () => ({delivered:app}));
    const edit = vi.fn<NonNullable<ReviewSource['edit']>>(async (input) => {
      await editDelay?.(input.text);
      return {ok:true,pointId:input.point.id,before:input.before,after:input.text === 'Use two.' ?
        'The handoff is set for two.' : 'The handoff is set for noon.',method:'rewrite'};
    });
    return {id,deliver,edit,connector:{
      app, edit, deliver,
      listAttention:async()=>[{threadId:id,app,title:'Fixture',project:app,attention:'report' as const,updatedAt:at}],
      getSource:async()=>({source,app}),
    } satisfies ReviewSource};
  }

  it('returns a stable empty revision without saving a draft', async () => {
    const n = external('notion');
    const {app,service,reviews} = http(harness().client,true,[n.connector]);
    await service.preload();
    const first = await (await app.request('/api/review/'+n.id)).json() as {revision?:string; sourceVersion?:string;notes:unknown[]};
    const second = await (await app.request('/api/review/'+n.id)).json() as typeof first;
    expect(first.sourceVersion).toBeTruthy();
    expect(first.revision).toBeTruthy();
    expect(second).toMatchObject({revision:first.revision,sourceVersion:first.sourceVersion,notes:[]});
    expect(await reviews.get(n.id)).toBeNull();
  });

  it('does not post a note saved after an empty Notion approval was confirmed', async () => {
    const n = external('notion');
    const {service} = http(harness().client,true,[n.connector]);
    await service.preload();
    const a = await service.getDraft(n.id,'A');
    const b = await service.getDeckHttp(n.id,'B');
    if (b.status !== 'ready') throw new Error('Missing deck');
    const updated = await service.putDraft(n.id,{sourceVersion:b.deck.sourceVersion,notes:[
      {pointId:b.deck.points[0]!.id,verdict:'note',text:'A second device wrote this.'},
    ]},'B');
    const result = await service.send(n.id,{requestKey:'approve-empty',deviceId:'A',
      sourceVersion:a.sourceVersion,revision:a.revision})
      .catch((e:unknown)=>({ok:false,code:(e as {code:string}).code,error:(e as Error).message}));
    expect(result).toMatchObject({ok:false,code:'changed',error:'Output changed. Review it again.'});
    expect(n.deliver).not.toHaveBeenCalled();
    expect(await service.getDraft(n.id)).toEqual(updated);
  });

  it('drops a stale Gmail replacement instead of sending noon under the new instruction to use two', async () => {
    const g = external('gmail');
    const {service} = http(harness().client,true,[g.connector]);
    await service.preload();
    const read = await service.getDeckHttp(g.id);
    if (read.status !== 'ready') throw new Error('Missing deck');
    const sourceVersion = read.deck.sourceVersion;
    const note = {pointId:read.deck.points[0]!.id,verdict:'note' as const,text:'Use noon.'};
    await service.putDraft(g.id,{sourceVersion,notes:[note]});
    const edited = await service.edit(g.id,note.pointId,note.text,{sourceVersion});
    expect(edited).toMatchObject({ok:true,after:'The handoff is set for noon.'});
    const changed = await service.putDraft(g.id,{sourceVersion,notes:[{...note,text:'Use two.',after:edited.after}]});
    const result = await service.send(g.id,{requestKey:'send-two',sourceVersion,revision:changed.revision});
    expect(result).toMatchObject({ok:false,error:'Review this edit again.'});
    expect(changed.notes[0]?.after).toBeUndefined();
    expect(g.deliver).not.toHaveBeenCalled();
  });
  it.each(['instruction verdict changed','instruction removed','old proof absent'] as const)(
    'only keeps or sends a valid Gmail replacement: %s', async (scenario) => {
      const g = external('gmail');
      const {service,reviews} = http(harness().client,true,[g.connector]);
      await service.preload();
      const read = await service.getDeckHttp(g.id);
      if (read.status !== 'ready') throw new Error('Missing deck');
      const sourceVersion = read.deck.sourceVersion;
      const note = {pointId:read.deck.points[0]!.id,verdict:'note' as const,text:'Use noon.'};
      await service.putDraft(g.id,{sourceVersion,notes:[note]});
      const edited = await service.edit(g.id,note.pointId,note.text,{sourceVersion});
      expect(edited).toMatchObject({ok:true,after:'The handoff is set for noon.',revision:expect.any(String)});
      if (scenario === 'old proof absent') {
        const stored = (await reviews.get(g.id))!;
        await reviews.put({...stored,revision:undefined,
          notes:stored.notes.map(({editProof: _oldProof,...one})=>one)});
      } else if (scenario === 'instruction removed') {
        const removed = await service.putDraft(g.id,{sourceVersion,notes:[]});
        expect(removed.revision).not.toBe(edited.revision);
        expect(removed.notes).toEqual([]);
      } else {
        const changed = await service.putDraft(g.id,{sourceVersion,notes:[{...note,verdict:'object',after:edited.after}]});
        expect(changed.revision).not.toBe(edited.revision);
        expect(changed.notes[0]!.after).toBeUndefined();
      }
      const before = await service.getDraft(g.id);
      const sent = await service.send(g.id,{requestKey:'Gmail-replacement-checked',
        sourceVersion:before.sourceVersion,revision:before.revision});
      if (scenario === 'instruction removed') {
        expect(sent).toMatchObject({ok:true});
        expect(g.deliver.mock.calls[0]?.[0].draft.notes).toEqual([]);
      } else {
        expect(sent).toMatchObject({ok:false,code:'edit_required',error:'Review this edit again.'});
        expect(g.deliver).not.toHaveBeenCalled();
        expect(await service.getDraft(g.id)).toEqual(before);
      }
    },
  );

  it('does not save a late Gmail replacement over a newer instruction', async () => {
    let entered!: () => void;
    let resume!: () => void;
    const drafting = new Promise<void>(r=>{entered=r;});
    const barrier = new Promise<void>(r=>{resume=r;});
    const g = external('gmail',async () => {entered();await barrier;});
    const {service} = http(harness().client,true,[g.connector]);
    await service.preload();
    const read = await service.getDeckHttp(g.id);
    if (read.status !== 'ready') throw new Error('Missing deck');
    const sourceVersion = read.deck.sourceVersion;
    const note = {pointId:read.deck.points[0]!.id,verdict:'note' as const,text:'Use noon.'};
    await service.putDraft(g.id,{sourceVersion,notes:[note]});
    const old = service.edit(g.id,note.pointId,note.text,{sourceVersion});
    await drafting;
    try {
      const newer = await service.putDraft(g.id,{sourceVersion,notes:[{...note,text:'Use two.'}]});
      resume();
      expect(await old).toMatchObject({ok:false,code:'edit_required',error:'Review this edit again.'});
      expect(await service.getDraft(g.id)).toEqual(newer);
    } finally { resume(); await old; }
  });

  it.each(['gmail','notion'] as const)('rejects a missing or superseded live %s revision without sending', async (target) => {
    const data = external(target);
    const {service} = http(harness().client,true,[data.connector]);
    await service.preload();
    const a = await service.getDeckHttp(data.id,'A');
    await service.getDeckHttp(data.id,'B');
    if (a.status !== 'ready') throw new Error('Missing deck');
    const sourceVersion = a.deck.sourceVersion;
    const note = {pointId:a.deck.points[0]!.id,verdict:'note' as const,text:'Use noon.'};
    const first = await service.putDraft(data.id,{sourceVersion,notes:[note]},'A');
    const second = await service.putDraft(data.id,{sourceVersion,notes:[{...note,text:'Use two.'}]},'B');
    expect(second.revision).toBeTruthy();
    for (const [key,version] of [['no-confirmation',{}],['only-version',{sourceVersion}]] as const) {
      await expect(service.send(data.id,{requestKey:key,...version})).rejects.toMatchObject({code:'client_update_required'});
    }
    const stale = await service.send(data.id,{requestKey:'superseded',sourceVersion,revision:first.revision})
      .catch((error:unknown)=>({ok:false,code:(error as {code:string}).code,error:(error as Error).message}));
    expect(stale).toMatchObject({ok:false,code:'changed',error:target === 'gmail' ?
      'Draft changed. Review it again.' : 'Output changed. Review it again.'});
    expect(data.deliver).not.toHaveBeenCalled();
    expect(await service.getDraft(data.id)).toEqual(second);
  });

  it('refuses an empty review send without a revision even though no notes are saved', async () => {
    const n = external('notion');
    const {service} = http(harness().client,true,[n.connector]);
    await service.preload();
    const cleared = await service.getDraft(n.id);
    await expect(service.send(n.id,{requestKey:'empty-version-only',sourceVersion:cleared.sourceVersion}))
      .rejects.toMatchObject({code:'client_update_required'});
    const ok = await service.send(n.id,{requestKey:'empty-version-and-revision',sourceVersion:cleared.sourceVersion,
      revision:cleared.revision});
    expect(ok).toMatchObject({ok:true,delivered:'notion'});
    expect(n.deliver.mock.calls[0]?.[0].draft.notes).toEqual([]);
  });

  it('cannot send a saved revision while a competing save is holding the review lock', async () => {
    const n = external('notion');
    const {service,reviews} = http(harness().client,true,[n.connector]);
    await service.preload();
    const a = await service.getDeckHttp(n.id,'A');
    await service.getDeckHttp(n.id,'B');
    if (a.status !== 'ready') throw new Error('Missing deck');
    const sourceVersion = a.deck.sourceVersion;
    const note = {pointId:a.deck.points[0]!.id,verdict:'note' as const,text:'Keep A.'};
    const first = await service.putDraft(n.id,{sourceVersion,notes:[note]},'A');
    const put = reviews.put.bind(reviews);
    let entered!: () => void;
    let resume!: () => void;
    const saving = new Promise<void>(r=>{entered=r;});
    const paused = new Promise<void>(r=>{resume=r;});
    const spy = vi.spyOn(reviews,'put').mockImplementationOnce(async (draft) => {entered();await paused;return put(draft);});
    const second = service.putDraft(n.id,{sourceVersion,notes:[{...note,text:'Keep B.'}]},'B');
    await saving;
    try {
      await expect(service.send(n.id,{requestKey:'while-B-saves',sourceVersion,revision:first.revision}))
        .rejects.toMatchObject({code:'changed'});
      expect(n.deliver).not.toHaveBeenCalled();
    } finally {
      resume();
      await second;
      spy.mockRestore();
    }
    expect((await service.getDraft(n.id)).notes[0]?.text).toBe('Keep B.');
  });

});
