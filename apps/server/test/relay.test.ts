import fs from 'node:fs';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOUD_FAILED_AUTH_PER_MINUTE, CLOUD_THREAD_LIVE_PER_MINUTE, CLOUD_THREAD_MESSAGES_PER_MINUTE } from '../src/cloud/limits.js';
import { DeskHub } from '../src/cloud/deskHub.js';
import { attachDeskSocket } from '../src/cloud/deskSocketServer.js';
import { loadSampleWorkspace } from '../src/cloud/sample.js';
import { CloudService } from '../src/cloud/service.js';
import { readEnv, type Env } from '../src/core/env.js';
import { DeckStore } from '../src/core/decks.js';
import { FakeT3Client, FakeTelegramNotifier } from '../src/core/fakes.js';
import { ReviewStore } from '../src/core/reviews.js';
import { PinpointService } from '../src/core/service.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import type { AttentionThread } from '../src/core/types.js';
import type { ReviewSource } from '../src/sources/types.js';
import { createApp } from '../src/http/app.js';
import { createCloudApp } from '../src/http/cloudApp.js';
import { DeskClient } from '../src/relay/deskClient.js';
import { DESK_CAPABILITIES, type CloudToDesk, type RelayRequest } from '../src/relay/protocol.js';
import { cleanupTestContext, makeTestContext, stubVoice } from './helpers.js';

const DEVICE_A = '11111111-1111-4111-8111-111111111111';
const DEVICE_B = '22222222-2222-4222-8222-222222222222';
const SECRET = 'a'.repeat(64);
const OTHER_SECRET = 'b'.repeat(64);

interface Harness {
  dir: string;
  env: Env;
  cloud: CloudService;
  server: Server;
  base: string;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

async function makeHarness(options: { relayTimeoutMs?: number } = {}): Promise<Harness> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pinpoint-relay-'));
  const env = readEnv({
    PINPOINT_MODE: 'cloud',
    PINPOINT_DATA_DIR: dir,
  });
  const cloud = new CloudService({
    env,
    sample: loadSampleWorkspace(env),
    voice: stubVoice,
    desk: new DeskHub({
      ...(options.relayTimeoutMs ? { relayTimeoutMs: options.relayTimeoutMs } : {}),
      log: () => undefined,
    }),
  });
  const app = createCloudApp({ cloud, log: () => undefined });
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as unknown as Server;
  if (!server.listening) await once(server, 'listening');
  const address = server.address() as AddressInfo;

  const detach = attachDeskSocket(server, cloud.desk, {
    heartbeatMs: 60_000,
    log: () => undefined,
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    cloud.stop();
    detach();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  };
  const harness: Harness = {
    dir,
    env,
    cloud,
    server,
    base: `http://127.0.0.1:${address.port}`,
    close,
  };
  cleanups.push(close);
  return harness;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup().catch(() => undefined);
  }
});

interface Waiter {
  predicate: (message: CloudToDesk) => boolean;
  resolve: (message: CloudToDesk) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class DeskPeer {
  readonly ws: WebSocket;
  readonly name: string;
  private readonly queue: CloudToDesk[] = [];
  private readonly waiters: Waiter[] = [];

  constructor(ws: WebSocket, name: string) {
    this.ws = ws;
    this.name = name;
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let message: CloudToDesk;
      try {
        message = JSON.parse(raw.toString()) as CloudToDesk;
      } catch {
        return;
      }
      const index = this.waiters.findIndex((waiter) => waiter.predicate(message));
      if (index >= 0) {
        const waiter = this.waiters.splice(index, 1)[0]!;
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.queue.push(message);
      }
    });
  }

  static async connect(port: number, secret = SECRET, name = 'Test Mac', capabilities?: unknown): Promise<DeskPeer> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/desk/connect`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    await once(ws, 'open');
    const peer = new DeskPeer(ws, name);
    peer.send({ type: 'hello', name, capabilities });
    return peer;
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  next(predicate: (message: CloudToDesk) => boolean = () => true, timeoutMs = 3_000): Promise<CloudToDesk> {
    const index = this.queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0]!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const at = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error('Timed out waiting for a desk message'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async pairCode(): Promise<string> {
    this.send({ type: 'request-pair-code', id: `code-${Math.random()}` });
    const message = await this.next((entry) => entry.type === 'pair-code');
    if (message.type !== 'pair-code') throw new Error('expected pair-code');
    return message.code;
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    this.ws.close();
    await once(this.ws, 'close').catch(() => undefined);
  }
}

interface Headers {
  [name: string]: string;
}

function deviceHeaders(device = DEVICE_A, token?: string): Headers {
  return {
    'x-pinpoint-device': device,
    ...(token ? { 'x-pinpoint-token': token } : {}),
  };
}

async function pair(base: string, code: string, device = DEVICE_A): Promise<{
  status: number;
  body: { ok: boolean; token?: string; desk?: { name: string }; error?: string };
  headers: Headers;
}> {
  const response = await fetch(`${base}/api/pair`, {
    method: 'POST',
    headers: { ...deviceHeaders(device), 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  return {
    status: response.status,
    body: (await response.json()) as {
      ok: boolean;
      token?: string;
      desk?: { name: string };
      error?: string;
    },
    headers: Object.fromEntries(response.headers.entries()),
  };
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for a condition');
}

/** Answer exactly one relayed request with a JSON body. */
async function answerJson(
  peer: DeskPeer,
  pending: Promise<Response>,
  handler: (request: RelayRequest) => { status?: number; body: unknown; contentType?: string },
): Promise<Response> {
  const message = await peer.next((entry) => entry.type === 'request');
  if (message.type !== 'request') throw new Error('expected request');
  const result = handler(message.request);
  peer.send({
    type: 'response',
    response: {
      id: message.request.id,
      status: result.status ?? 200,
      contentType: result.contentType ?? 'application/json',
      bodyBase64: Buffer.from(JSON.stringify(result.body)).toString('base64'),
    },
  });
  return pending;
}

function upgradeStatus(port: number, headers: Headers = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/desk/connect`, { headers });
    const timer = setTimeout(() => reject(new Error('upgrade timed out')), 3_000);
    timer.unref?.();
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      const status = response.statusCode ?? 0;
      response.resume();
      resolve(status);
    });
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error('upgrade unexpectedly succeeded'));
    });
    ws.on('error', () => {
      // A closed socket also reports an error; unexpected-response wins.
    });
  });
}

describe('desk WebSocket relay', () => {
  it(
    'pairs a device and relays inbox, deck and review calls to a real in-process desk app',
    { timeout: 20_000 },
    async () => {
      const context = await makeTestContext();
      const harness = await makeHarness();
      const deskApp = createApp({ service: context.service });
      const client = new DeskClient({
        cloudUrl: harness.base,
        secret: SECRET,
        name: 'Test Mac',
        answer: async (request) => deskApp.fetch(request),
        log: () => undefined,
        reconnect: false,
      });
      try {
        client.start();
        const code = await client.requestPairCode();
        const paired = await pair(harness.base, code.code);
        expect(paired.status).toBe(200);
        expect(paired.body).toMatchObject({ ok: true, desk: { name: 'Test Mac' } });
        const token = paired.body.token;
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

        const health = await fetch(`${harness.base}/api/health`, {
          headers: deviceHeaders(DEVICE_A, token),
        });
        expect(health.status).toBe(200);
        expect(await health.json()).toMatchObject({
          workspace: 'desk',
          pairing: true,
          desk: { name: 'Test Mac', online: true },
        });

        const inboxResponse = await fetch(`${harness.base}/api/inbox`, {
          headers: { ...deviceHeaders(DEVICE_A, token), origin: 'null' },
        });
        expect(inboxResponse.status).toBe(200);
        expect(inboxResponse.headers.get('access-control-allow-origin')).toBe('*');
        const inbox = (await inboxResponse.json()) as {
          items: { threadId: string; title: string }[];
          updatedAt: string;
        };
        expect(inbox.items.length).toBeGreaterThan(0);
        const first = inbox.items[0]!;

        const deckResponse = await fetch(
          `${harness.base}/api/deck/${encodeURIComponent(first.threadId)}`,
          { headers: deviceHeaders(DEVICE_A, token) },
        );
        expect(deckResponse.status).toBe(200);
        const deck = (await deckResponse.json()) as {
          threadId: string;
          sourceMessageId: string;
          sourceText?: string;
          points: { id: string; quote: string }[];
        };
        expect(deck.threadId).toBe(first.threadId);
        expect(deck.points.length).toBeGreaterThan(0);
        const original = await context.t3.getSource(first.threadId);
        expect(deck.sourceMessageId).toBe(original.sourceMessageId);
        expect(deck.sourceText).toBe(original.text);

        // Method, path, query, content type and body all survive the relay.
        const reviewResponse = await fetch(
          `${harness.base}/api/review/${encodeURIComponent(first.threadId)}?probe=1`,
          {
            method: 'PUT',
            headers: {
              ...deviceHeaders(DEVICE_A, token),
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              notes: [{ pointId: deck.points[0]!.id, verdict: 'note', text: 'Looks right' }],
            }),
          },
        );
        expect(reviewResponse.status).toBe(200);
        expect(await reviewResponse.json()).toMatchObject({
          threadId: first.threadId,
          notes: [{ pointId: deck.points[0]!.id, verdict: 'note', text: 'Looks right' }],
        });

        // A stopped desk keeps its pairing but reports offline, then relays 503.
        client.stop();
        await waitUntil(
          () => harness.cloud.desk.check(DEVICE_A, token!)?.online === false,
        );
        const offlineHealth = await fetch(`${harness.base}/api/health`, {
          headers: deviceHeaders(DEVICE_A, token),
        });
        expect(await offlineHealth.json()).toMatchObject({
          workspace: 'desk',
          desk: { name: 'Test Mac', online: false },
        });
        const offlineInbox = await fetch(`${harness.base}/api/inbox`, {
          headers: deviceHeaders(DEVICE_A, token),
        });
        expect(offlineInbox.status).toBe(503);
        expect(await offlineInbox.json()).toEqual({
          error: 'Your desk is offline. Start Pinpoint on your computer.',
          code: 'desk_offline',
        });

        // Unpair returns the device to its private sample workspace.
        const unpair = await fetch(`${harness.base}/api/pair`, {
          method: 'DELETE',
          headers: deviceHeaders(DEVICE_A, token),
        });
        expect(unpair.status).toBe(200);
        const sampleHealth = await fetch(`${harness.base}/api/health`, {
          headers: deviceHeaders(DEVICE_A, token),
        });
        expect(await sampleHealth.json()).toMatchObject({
          workspace: 'sample',
          pairing: true,
        });
        const sampleInbox = await fetch(`${harness.base}/api/inbox`, {
          headers: deviceHeaders(DEVICE_A, token),
        });
        expect(sampleInbox.status).toBe(200);
        const sample = (await sampleInbox.json()) as { items: unknown[] };
        expect(sample.items.length).toBeGreaterThan(0);
      } finally {
        client.stop();
        await harness.close();
        await cleanupTestContext(context);
      }
    },
  );

  it('rejects a missing or wrong desk secret at the upgrade', async () => {
    const harness = await makeHarness();
    try {
      const port = (harness.server.address() as AddressInfo).port;
      expect(await upgradeStatus(port)).toBe(401);
      expect(await upgradeStatus(port, { Authorization: 'Bearer short' })).toBe(401);
      expect(await upgradeStatus(port, { Authorization: 'Basic abc' })).toBe(401);
    } finally {
      await harness.close();
    }
  });

  it('replaces the old socket when the same desk secret reconnects', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const first = await DeskPeer.connect(port);
    try {
      const replacement = await DeskPeer.connect(port, SECRET, 'Replacement');
      const [code] = await once(first.ws, 'close');
      expect(code).toBe(4001);

      const pairing = await pair(harness.base, await replacement.pairCode());
      expect(pairing.body).toMatchObject({ ok: true, desk: { name: 'Replacement' } });
      const token = pairing.body.token!;

      const pending = fetch(`${harness.base}/api/inbox`, {
        headers: deviceHeaders(DEVICE_A, token),
      });
      const answered = await answerJson(replacement, pending, () => ({
        body: { items: [], updatedAt: new Date().toISOString() },
      }));
      expect(answered.status).toBe(200);
      await replacement.close();
    } finally {
      await first.close();
      await harness.close();
    }
  });

  it('relays the new thread routes, the stable request key, and an unchanged desk error', async () => {
    const harness = await makeHarness();
    const seen: {path: string; key: string | null; body?: unknown}[] = [];
    const failure = {ok:false, threadId:'note:one', code:'changed', error:'Output changed. Open it again.'};
    const live = {threadId:'note:one',title:'Test thread',state:'working',runId:'run-1',progress:['Reading docs'],updatedAt:'2026-11-29T00:00:00Z'};
    const client = new DeskClient({
      cloudUrl:harness.base, secret:SECRET, name:'Test desk', reconnect:false, log:() => undefined,
      fixtureCapabilities:DESK_CAPABILITIES,
      answer:async (request) => {
        seen.push({path:new URL(request.url).pathname,key:request.headers.get('idempotency-key'),
          ...(request.method==='POST' ? {body:await request.json()} : {})});
        return request.method==='POST' ? Response.json(failure,{status:409}) : Response.json(live);
      },
    });
    try {
      client.start();
      const code = await client.requestPairCode();
      const paired = await pair(harness.base,code.code);
      const token=paired.body.token!;
      const route = harness.base+'/api/thread/note%3Aone';
      const headers={...deviceHeaders(DEVICE_A,token),'content-type':'application/json'};
      const original={intent:'approve',expectedMessageId:'previous-id'};
      const rejected=await fetch(route+'/message',{method:'POST',headers:{...headers,'idempotency-key':'tap-id-1'},body:JSON.stringify(original)});
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toEqual(failure);
      const progress=await fetch(route+'/live',{headers});
      expect(progress.status).toBe(200);
      expect(await progress.json()).toEqual(live);
      expect(seen).toEqual([
        {path:'/api/thread/note%3Aone/message',key:'tap-id-1',body:original},
        {path:'/api/thread/note%3Aone/live',key:null},
      ]);
      expect((await fetch(harness.base+'/api/thread/note%3Aone/unknown',{headers})).status).toBe(404);
      expect(seen.length).toBe(2);
    } finally {
      client.stop();
      await harness.close();
    }
  });

  it('clearly marks unpaired control as sample and independently limits messages and live polls', async () => {
    const harness = await makeHarness();
    try {
      const headers={...deviceHeaders(DEVICE_A),'x-pinpoint-sample':'developer','content-type':'application/json'};
      const route=harness.base+'/api/thread/login-fix';
      for(let i=0;i<CLOUD_THREAD_MESSAGES_PER_MINUTE;i+=1) {
        const r=await fetch(route+'/message',{method:'POST',headers:{...headers,'Idempotency-Key':`sample-${i}`},body:JSON.stringify({intent:'reply',text:'Sample only'})});
        expect(r.status).toBe(200);
        expect(await r.json()).toMatchObject({ok:true,delivered:'sample'});
      }
      const capped=await fetch(route+'/message',{method:'POST',headers:{...headers,'Idempotency-Key':'sample-capped'},body:JSON.stringify({intent:'reply',text:'Sample only'})});
      expect(capped.status).toBe(429);
      for(let i=0;i<CLOUD_THREAD_LIVE_PER_MINUTE;i+=1) {
        const r=await fetch(route+'/live',{headers});
        expect(r.status).toBe(200);
        expect(await r.json()).toMatchObject({progress:['Sample only. No T3 agent is connected.']});
      }
      const cappedLive=await fetch(route+'/live',{headers});
      expect(cappedLive.status).toBe(429);
      expect(Number(cappedLive.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      await harness.close();
    }
  });

  it('refuses a mixed sentence review on a legacy desk before making a relay call', async () => {
    const harness = await makeHarness({ relayTimeoutMs: 200 });
    const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port);
    try {
      const pairing = await pair(harness.base, await peer.pairCode());
      const headers = { ...deviceHeaders(DEVICE_A, pairing.body.token), 'content-type': 'application/json' };
      const response = await fetch(harness.base + '/api/review/fixture', {
        method: 'PUT', headers, body: JSON.stringify({ notes: [
          { pointId: 'p1', verdict: 'note', text: 'Ordinary' },
          { pointId: 's:0-12', verdict: 'note', quote: 'Example text', text: 'Keep this note' },
        ] }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'Update Pinpoint on your computer' });
      await expect(peer.next((entry) => entry.type === 'request', 50)).rejects.toThrow(/Timed out/);
    } finally {
      await peer.close();
    }
  });

  it('never relays unlisted methods to an otherwise valid paired route', async () => {
    const harness = await makeHarness({ relayTimeoutMs: 200 });
    const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port);
    try {
      const pairing = await pair(harness.base, await peer.pairCode());
      const headers = deviceHeaders(DEVICE_A, pairing.body.token);
      for (const method of ['PATCH', 'HEAD']) {
        const result = await fetch(harness.base + '/api/thread/fixture/live', { method, headers });
        expect(result.status).toBe(404);
      }
      for (const path of [
        '/api/thread/fixture%2Fextra/live',
        '/api/thread/fixture%252Fextra/live',
        '/api/thread/fixture/live/extra',
        '/api/thread/fixture/live/',
      ]) {
        expect((await fetch(harness.base + path, { headers })).status).toBe(404);
      }
      const badPreflight = await fetch(harness.base + '/api/thread/fixture/live?unused=1', {
        method: 'OPTIONS',
        headers: { origin: 'null', 'access-control-request-method': 'PUT' },
      });
      expect(badPreflight.status).toBe(404);
      const goodPreflight = await fetch(harness.base + '/api/thread/fixture/live', {
        method: 'OPTIONS',
        headers: { origin: 'null', 'access-control-request-method': 'GET' },
      });
      expect(goodPreflight.status).toBe(204);
      await expect(peer.next((entry) => entry.type === 'request', 50)).rejects.toThrow(/Timed out/);
    } finally {
      await peer.close();
    }
  });

  it.each([[undefined], [[]], [['thread-live:v1', 1]]])(
    'treats a missing, empty or malformed capability list as legacy', async (capabilities) => {
      const harness = await makeHarness({ relayTimeoutMs: 200 });
      const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port, SECRET, 'Legacy', capabilities);
      try {
        const paired = await pair(harness.base, await peer.pairCode());
        const headers = deviceHeaders(DEVICE_A, paired.body.token);
        const live = await fetch(harness.base + '/api/thread/fixture/live', { headers });
        expect(await live.json()).toEqual({ code: 'desk_update_required', error: 'Update Pinpoint on your computer' });
        expect(live.status).toBe(409);
        const message = await fetch(harness.base + '/api/thread/fixture/message', {
          method: 'POST', headers, body: JSON.stringify({ intent: 'reply', text: 'Fixture note.' }),
        });
        expect(await message.json()).toMatchObject({
          ok: false, threadId: 'fixture', error: 'Update Pinpoint on your computer',
        });
        expect(message.status).toBe(409);
        await expect(peer.next((entry) => entry.type === 'request', 50)).rejects.toThrow(/Timed out/);
      } finally {
        await peer.close();
      }
    },
  );

  it('blocks reviews after reconnecting to a legacy desk, even beside another current connection', async () => {
    const harness = await makeHarness({ relayTimeoutMs: 300 });
    const port = (harness.server.address() as AddressInfo).port;
    const newDesk = await DeskPeer.connect(port, SECRET, 'Current', DESK_CAPABILITIES);
    const base = harness.base + '/api/review/fixture';
    const mixed = {
      threadId: 'fixture', sourceMessageId: 'fixture-version', updatedAt: '2026-01-01T00:00:00.000Z', seen: [],
      notes: [{ pointId: 'p1', verdict: 'note' }, { pointId: 's:0-12', quote: 'Fixture text', verdict: 'note' }],
    };
    const pairing = await pair(harness.base, await newDesk.pairCode());
    const headers = { ...deviceHeaders(DEVICE_A, pairing.body.token), 'content-type': 'application/json' };
    const put = fetch(base, { method: 'PUT', headers, body: JSON.stringify(mixed) });
    expect((await answerJson(newDesk, put, (request) => {
      expect(request.method).toBe('PUT');
      return { body: mixed };
    })).status).toBe(200);

    const legacy = await DeskPeer.connect(port, SECRET, 'Legacy');
    // A second desk's new capabilities must not affect the device paired here.
    const different = await DeskPeer.connect(port, OTHER_SECRET, 'Different', DESK_CAPABILITIES);
    try {
      await legacy.pairCode(); // handshake barrier, no pairing change
      for (const action of ['preview', 'send']) {
        const refused = await fetch(base + '/' + action, {
          method:'POST',headers:{...headers,'idempotency-key':'fixture-reconnect'},body:'{}',
        });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code:'desk_update_required',error:'Update Pinpoint on your computer' });
      }
      await expect(legacy.next((entry) => entry.type === 'request', 50)).rejects.toThrow(/Timed out/);
      await expect(different.next((entry) => entry.type === 'request', 50)).rejects.toThrow(/Timed out/);
      const read = fetch(base,{headers});
      expect((await answerJson(legacy,read,()=>({body:mixed}))).status).toBe(200);
    } finally {
      await newDesk.close();
      await legacy.close();
      await different.close();
    }
  });

  it('refuses a legacy ordinary review save before sending any frame', async () => {
    const harness = await makeHarness({relayTimeoutMs:100});
    const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port);
    try {
      const pairResult = await pair(harness.base, await peer.pairCode());
      const response = await fetch(harness.base + '/api/review/fixture', {
        method:'PUT', headers:deviceHeaders(DEVICE_A,pairResult.body.token),
        body:JSON.stringify({notes:[{pointId:'p1',verdict:'note',text:'Fixture'}]}),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({code:'desk_update_required',error:'Update Pinpoint on your computer'});
    } finally { await peer.close(); }
  });

  it.each(['timeout','disconnect'])('marks an already dispatched task %s as unconfirmed and does not retry it', async (failure) => {
    const harness = await makeHarness({relayTimeoutMs:200});
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port, SECRET, 'Current', DESK_CAPABILITIES);
    try {
      const pairResult = await pair(harness.base, await peer.pairCode());
      const pending = fetch(harness.base + '/api/task',{
        method:'POST',headers:{...deviceHeaders(DEVICE_A,pairResult.body.token),'Idempotency-Key':'fixture-task'},body:JSON.stringify({text:'Stand-in task'}),
      });
      expect(await peer.next((msg)=>msg.type==='request')).toMatchObject({request:{method:'POST',path:'/api/task'}});
      if (failure === 'disconnect') await peer.close();
      const response = await pending;
      expect(response.status).toBe(failure==='timeout'?504:502);
      expect(await response.json()).toMatchObject({code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
      const replacement = await DeskPeer.connect(port, SECRET, 'Current', DESK_CAPABILITIES);
      try { await expect(replacement.next((msg)=>msg.type==='request',50)).rejects.toThrow(/Timed out/); }
      finally { await replacement.close(); }
    } finally { await peer.close(); }
  });

  it('never forwards a live task to a desk which cannot honor the key', async () => {
    const harness=await makeHarness();
    const peer=await DeskPeer.connect((harness.server.address() as AddressInfo).port, SECRET, 'Old desk',
      DESK_CAPABILITIES.filter((cap)=>cap!=='idempotent-task:v1'));
    try {
      const paired=await pair(harness.base,await peer.pairCode());
      const response=await fetch(harness.base+'/api/task',{method:'POST',
        headers:{...deviceHeaders(DEVICE_A,paired.body.token),'Idempotency-Key':'fixture-task'},body:'{"text":"Fixture."}'});
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({code:'desk_update_required',error:'Update Pinpoint on your computer'});
      await expect(peer.next((entry)=>entry.type==='request',50)).rejects.toThrow(/Timed out/);
    } finally {await peer.close();}
  });

  it('rejects missing and duplicate live task headers before the relay and still accepts old sample tasks', async ()=>{
    const harness=await makeHarness();
    const peer=await DeskPeer.connect((harness.server.address() as AddressInfo).port, SECRET, 'Current', DESK_CAPABILITIES);
    try {
      const paired=await pair(harness.base,await peer.pairCode());
      const url=harness.base+'/api/task';
      const body='{"text":"Fixture."}';
      const headers=new Headers(deviceHeaders(DEVICE_A,paired.body.token));
      let response=await fetch(url,{method:'POST',headers,body});
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ok:false,code:'client_update_required',error:'Update Pinpoint on your glasses'});
      headers.append('Idempotency-Key','the-same-key');
      headers.append('Idempotency-Key','the-same-key');
      response=await fetch(url,{method:'POST',headers,body});
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({code:'bad_request',error:'Invalid request key.'});
      await expect(peer.next((entry)=>entry.type==='request',50)).rejects.toThrow(/Timed out/);
      response=await fetch(url,{method:'POST',headers:deviceHeaders(DEVICE_B),body});
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ok:true});
    } finally {await peer.close();}
  });

  it('passes the exact saved T3 revision through the paired relay', async ()=>{
    const harness=await makeHarness();
    const id='fixture-thread';
    const content='The first sentence is ready to review. The second sentence is unchanged.';
    const noteA='Text chosen by device A.';
    const noteB='Text chosen by device B.';
    const applied:string[] = [];
    const stamp='2026-11-23T10:00:00Z';
    const thread: AttentionThread={threadId:id,title:'Fixture',project:'Fixture',app:'t3',attention:'report',updatedAt:stamp};
    const source: ReviewSource={
      app:'t3',listAttention:async()=>[thread],getSource:async()=>({app:'t3',
        source:{app:'t3',sourceMessageId:'original',kind:'reply',text:content}}),
      deliver:async ({draft})=>{applied.push(draft.notes[0]?.text ?? 'empty');return {delivered:'t3'};},
    };
    const env=readEnv({PINPOINT_MODE:'live',T3_PROJECTS:'Fixture',PINPOINT_DATA_DIR:path.join(harness.dir,'desk')});
    const t3=Object.assign(new FakeT3Client([]),{
      assertAllowedThread:async (threadId:string)=>{if (threadId!==id) throw new Error('Outside the fixture scope');},
    });
    const service=new PinpointService({env,t3,t3Live:true,
      telegram:new FakeTelegramNotifier(),voice:stubVoice,splitter:createNaiveSplitter(),
      decks:new DeckStore(env.dataDir),reviews:new ReviewStore(env.dataDir),sources:[source]});
    const deskApp=createApp({service});
    const desk=new DeskClient({cloudUrl:harness.base,secret:SECRET,name:'Fixture desk',
      answer:async (request)=>deskApp.fetch(request),log:()=>undefined,reconnect:false});
    try {
      await service.preload();
      desk.start();
      const tokenA=(await pair(harness.base,(await desk.requestPairCode()).code,DEVICE_A)).body.token;
      const tokenB=(await pair(harness.base,(await desk.requestPairCode()).code,DEVICE_B)).body.token;
      const headersA={...deviceHeaders(DEVICE_A,tokenA),'Content-Type':'application/json'};
      const headersB={...deviceHeaders(DEVICE_B,tokenB),'Content-Type':'application/json'};
      const item=encodeURIComponent(id);
      const route=harness.base+'/api/review/'+item;
      const deckA=await (await fetch(harness.base+'/api/deck/'+item,{headers:headersA})).json();
      const deckB=await (await fetch(harness.base+'/api/deck/'+item,{headers:headersB})).json();
      expect(deckA.sourceVersion).toEqual(expect.any(String));
      expect(deckA.sourceVersion).toBe(deckB.sourceVersion);
      const version=deckA.sourceVersion;
      const sideA=await (await fetch(route,{headers:headersA})).json();
      expect(sideA.revision).toEqual(expect.any(String));
      expect((await (await fetch(route,{headers:headersA})).json()).revision).toBe(sideA.revision);
      async function save(headers:Record<string,string>,text:string) {
        const response=await fetch(route,{method:'PUT',headers,body:JSON.stringify({sourceVersion:version,
          notes:[{pointId:deckA.points[0].id,verdict:'note',text}]})});
        expect(response.status).toBe(200);
        const saved=await response.json();
        expect(saved.revision).toEqual(expect.any(String));
        return saved;
      }
      const savedA=await save(headersA,noteA);
      const savedB=await save(headersB,noteB);
      expect(savedA.revision).not.toBe(savedB.revision);
      expect((await (await fetch(route,{headers:headersB})).json()).revision).toBe(savedB.revision);
      const preview=await fetch(route+'/preview',{method:'POST',headers:headersB,body:'{}'});
      expect(preview.status).toBe(200);
      expect((await (await fetch(route,{headers:headersB})).json()).revision).toBe(savedB.revision);
      const send=(headers:Record<string,string>,key:string,body:unknown)=>fetch(route+'/send',{method:'POST',
        headers:{...headers,'Idempotency-Key':key},body:JSON.stringify(body)});
      for (const [key,body] of [['old-client',{}], ['no-revision',{sourceVersion:version}]] as const) {
        const rejected=await send(headersA,key,body);
        expect(rejected.status).toBe(409);
        expect(await rejected.json()).toMatchObject({code:'client_update_required',error:'Update Pinpoint on your glasses'});
      }
      const stale=await send(headersA,'earlier-revision',{sourceVersion:version,revision:savedA.revision});
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({code:'changed'});
      expect(applied).toEqual([]);
      const matched=await send(headersB,'current-revision',{sourceVersion:version,revision:savedB.revision});
      expect(matched.status).toBe(200);
      expect(await matched.json()).toMatchObject({ok:true,delivered:'t3'});
      expect(applied).toEqual([noteB]);
    } finally {
      desk.stop();
      await service.stop();
    }
  });

  it('fails closed for Gmail sends on a legacy connection without forwarding an action', async () => {
    const harness = await makeHarness({ relayTimeoutMs: 120 });
    const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port);
    try {
      const paired = await pair(harness.base, await peer.pairCode());
      const headers = deviceHeaders(DEVICE_A, paired.body.token);
      const send = await fetch(harness.base + '/api/review/gmail%3Afixture/send', {method:'POST',headers});
      expect(send.status).toBe(409);
      expect(await send.json()).toMatchObject({error:'Update Pinpoint on your computer'});
    } finally {
      await peer.close();
    }
  });

  it('requires one well-formed key and preserves the exact key and typed desk result through the relay', async () => {
    const harness = await makeHarness();
    const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port, SECRET, 'Current', DESK_CAPABILITIES);
    try {
      const paired = await pair(harness.base, await peer.pairCode());
      const url=harness.base+'/api/review/fixture/send';
      const headers=deviceHeaders(DEVICE_A, paired.body.token);
      const missing=await fetch(url,{method:'POST',headers});
      expect(missing.status).toBe(409);
      expect(await missing.json()).toMatchObject({code:'client_update_required',error:'Update Pinpoint on your glasses'});
      for(const value of ['invalid key','x'.repeat(129),'one, two']) {
        const invalid=await fetch(url,{method:'POST',headers:{...headers,'Idempotency-Key':value}});
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({code:'bad_request',error:'Invalid request key.'});
      }
      await expect(peer.next((item)=>item.type==='request',50)).rejects.toThrow(/Timed out/);
      const key='Case:Preserved._-';
      for (const [status,body] of [
        [409,{ok:false,code:'client_update_required',error:'Update Pinpoint on your glasses'}],
        [502,{ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'}],
      ] as const) {
        const attempt=fetch(url,{method:'POST',headers:{...headers,'Idempotency-Key':key}});
        const answer=await answerJson(peer,attempt,(request)=>{
          expect(request.idempotencyKey).toBe(key);
          return {status,body};
        });
        expect(answer.status).toBe(status);
        expect(await answer.json()).toEqual(body);
      }
    } finally {await peer.close();}
  });

  it('reports a timed-out compatibility check as nothing sent, without forwarding the write', async () => {
    const harness=await makeHarness({relayTimeoutMs:100});
    const peer=await DeskPeer.connect((harness.server.address() as AddressInfo).port, SECRET, 'Partial',
      DESK_CAPABILITIES.filter((cap)=>cap!=='sentence-review:v1'));
    try {
      const paired=await pair(harness.base,await peer.pairCode());
      const response=fetch(harness.base+'/api/review/fixture/send',{method:'POST',
        headers:{...deviceHeaders(DEVICE_A,paired.body.token),'Idempotency-Key':'preflight-timeout'}});
      expect(await peer.next((entry)=>entry.type==='request')).toMatchObject({request:{method:'GET'}});
      const outcome=await response;
      expect(outcome.status).toBe(504);
      expect(await outcome.json()).toEqual({code:'desk_check_failed',error:'Could not check the desk. Nothing sent.'});
      await expect(peer.next((item)=>item.type==='request',50)).rejects.toThrow(/Timed out/);
    } finally {await peer.close();}
  });

  it('reports a paired but disconnected desk as a write which was never sent', async () => {
    const harness=await makeHarness();
    const peer=await DeskPeer.connect((harness.server.address() as AddressInfo).port);
    const paired=await pair(harness.base,await peer.pairCode());
    await peer.close();
    const response=await fetch(harness.base+'/api/task',{method:'POST',
      headers:{...deviceHeaders(DEVICE_A,paired.body.token),'Idempotency-Key':'fixture-task'},body:'{"text":"Fixture"}'});
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({code:'desk_offline',error:'Desk offline. Nothing sent.'});
  });

  it.each([undefined, 'notion'])('only sends a review lacking the Gmail capability when the desk proves a non-Gmail source (%s)', async (app) => {
    const harness = await makeHarness();
    const peer = await DeskPeer.connect((harness.server.address() as AddressInfo).port, SECRET, 'Review-safe',
      DESK_CAPABILITIES.filter((cap) => cap !== 'safe-gmail-send:v1'));
    try {
      const paired = await pair(harness.base, await peer.pairCode());
      const send = fetch(harness.base + '/api/review/opaque-fixture/send', {
        method:'POST',headers:{...deviceHeaders(DEVICE_A, paired.body.token),'idempotency-key':'proof-key'},
      });
      const proved = answerJson(peer, send, (req) => {
        expect(req.path).toBe('/api/inbox');
        return {body:{items:[{threadId:'opaque-fixture',app}]}};
      });
      if (!app) {
        const result = await proved;
        expect(result.status).toBe(409);
        expect(await result.json()).toMatchObject({code:'desk_update_required'});
        await expect(peer.next((item) => item.type === 'request', 50)).rejects.toThrow(/Timed out/);
      } else {
        const result = await answerJson(peer, proved, (req) => {
          expect(req).toMatchObject({method:'POST',path:'/api/review/opaque-fixture/send'});
          return {body:{ok:true,delivered:'notion'}};
        });
        expect(await result.json()).toMatchObject({ok:true,delivered:'notion'});
      }
    } finally { await peer.close(); }
  });

  it('does not transfer a checked send to a connection that replaced the legacy desk mid-request', async () => {
    const harness = await makeHarness({ relayTimeoutMs: 500 });
    const port = (harness.server.address() as AddressInfo).port;
    const legacy = await DeskPeer.connect(port, SECRET, 'Partial',
      DESK_CAPABILITIES.filter((cap) => cap !== 'sentence-review:v1'));
    const paired = await pair(harness.base, await legacy.pairCode());
    const send = fetch(harness.base + '/api/review/fixture/send', {
      method: 'POST', headers: {...deviceHeaders(DEVICE_A, paired.body.token),'idempotency-key':'proof-key'},
    });
    const checking = await legacy.next((entry) => entry.type === 'request');
    expect(checking).toMatchObject({ request: { method: 'GET', path: '/api/review/fixture' } });
    const replacement = await DeskPeer.connect(port, SECRET, 'Replacement', DESK_CAPABILITIES);
    try {
      const result = await send;
      expect(result.status).toBe(502);
      expect(await result.json()).toMatchObject({code:'desk_check_failed',error:'Could not check the desk. Nothing sent.'});
      await expect(replacement.next((entry) => entry.type === 'request', 50)).rejects.toThrow(/Timed out/);
    } finally {
      await legacy.close();
      await replacement.close();
    }
  });

  it('keeps failed-token and sample traffic out of the paired device budget', async () => {
    const harness = await makeHarness();
    let relayed = 0;
    const client = new DeskClient({
      cloudUrl: harness.base, secret: SECRET, name: 'Test desk', reconnect: false, log: () => undefined,
      fixtureCapabilities:DESK_CAPABILITIES,
      answer: async () => { relayed += 1; return Response.json({ desk: true }); },
    });
    client.start();
    try {
      const paired = await pair(harness.base, (await client.requestPairCode()).code);
      const path = harness.base + '/api/thread/login-fix/live';
      const pairedHeaders = deviceHeaders(DEVICE_A, paired.body.token);
      const stale = deviceHeaders(DEVICE_A, OTHER_SECRET);
      for (let attempt = 0; attempt < CLOUD_FAILED_AUTH_PER_MINUTE; attempt += 1) {
        const result = await fetch(path, { headers: stale });
        expect(result.status).toBe(200);
      }
      const denied = await fetch(path, { headers: { ...stale,
        'x-forwarded-for': '127.0.0.2', 'cf-connecting-ip': '127.0.0.3', 'x-pinpoint-client-ip': '127.0.0.4',
      } });
      expect(denied.status).toBe(429);
      expect(relayed).toBe(0);

      for (let attempt = 0; attempt < CLOUD_THREAD_LIVE_PER_MINUTE; attempt += 1) {
        expect((await fetch(path, { headers: deviceHeaders(DEVICE_A) })).status).toBe(200);
        expect(await (await fetch(path, { headers: pairedHeaders })).json()).toEqual({ desk: true });
      }
      expect((await fetch(path, { headers: pairedHeaders })).status).toBe(429);
      expect((await fetch(path, { headers: pairedHeaders, method: 'HEAD' })).status).toBe(404);
      expect(relayed).toBe(CLOUD_THREAD_LIVE_PER_MINUTE);
    } finally {
      client.stop();
    }
  });

  it('caps a relayed request at 2 MB before it reaches the desk', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port, SECRET, 'Current', DESK_CAPABILITIES);
    try {
      const pairing = await pair(harness.base, await peer.pairCode());
      const token = pairing.body.token!;

      const tooBig = await fetch(`${harness.base}/api/review/login-fix`, {
        method: 'PUT',
        headers: {
          ...deviceHeaders(DEVICE_A, token),
          'content-type': 'application/json',
        },
        body: 'x'.repeat(2 * 1024 * 1024 + 1),
      });
      expect(tooBig.status).toBe(413);
      expect(await tooBig.json()).toMatchObject({ code: 'too_large' });
    } finally {
      await peer.close();
      await harness.close();
    }
  });

  it('rejects a desk response over 2 MB with 502', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port);
    try {
      const pairing = await pair(harness.base, await peer.pairCode());
      const token = pairing.body.token!;
      const pending = fetch(`${harness.base}/api/inbox`, {
        headers: deviceHeaders(DEVICE_A, token),
      });
      const message = await peer.next((entry) => entry.type === 'request');
      if (message.type !== 'request') throw new Error('expected request');
      peer.send({
        type: 'response',
        response: {
          id: message.request.id,
          status: 200,
          contentType: 'application/json',
          bodyBase64: Buffer.alloc(2 * 1024 * 1024 + 1, 0x61).toString('base64'),
        },
      });
      const response = await pending;
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: 'desk_too_large' });
    } finally {
      await peer.close();
      await harness.close();
    }
  });

  it('returns 504 when the desk never answers', async () => {
    const harness = await makeHarness({ relayTimeoutMs: 150 });
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port);
    try {
      const pairing = await pair(harness.base, await peer.pairCode());
      const token = pairing.body.token!;
      const response = await fetch(`${harness.base}/api/inbox`, {
        headers: deviceHeaders(DEVICE_A, token),
      });
      expect(response.status).toBe(504);
      expect(await response.json()).toMatchObject({ code: 'desk_timeout' });
    } finally {
      await peer.close();
      await harness.close();
    }
  });

  it('rate-limits wrong pairing codes per device and IP', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port);
    try {
      // A live desk with a real code, but the attacker guesses five times.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await pair(harness.base, 'AAAA-BBBB');
        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({ ok: false });
      }
      const limited = await pair(harness.base, 'AAAA-BBBB');
      expect(limited.status).toBe(429);
      expect(limited.body).toMatchObject({ ok: false });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

      // Even the real code cannot be redeemed after the budget is gone.
      const real = await peer.pairCode();
      expect((await pair(harness.base, real)).status).toBe(429);
    } finally {
      await peer.close();
      await harness.close();
    }
  });

  it('revokes every device paired to the desk on request', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port);
    try {
      const a = await pair(harness.base, await peer.pairCode(), DEVICE_A);
      const b = await pair(harness.base, await peer.pairCode(), DEVICE_B);
      expect(a.body.ok && b.body.ok).toBe(true);
      const tokenA = a.body.token!;
      const tokenB = b.body.token!;

      peer.send({ type: 'unpair-all', id: 'wipe-1' });
      const reply = await peer.next(
        (entry) => entry.type === 'unpaired' && entry.id === 'wipe-1',
      );
      expect(reply).toMatchObject({ type: 'unpaired', removed: 2 });

      const pairs = [
        [DEVICE_A, tokenA],
        [DEVICE_B, tokenB],
      ] as const;
      for (const [device, token] of pairs) {
        const response = await fetch(`${harness.base}/api/inbox`, {
          headers: deviceHeaders(device, token),
        });
        expect(response.status).toBe(200); // sample workspace again
      }
    } finally {
      await peer.close();
      await harness.close();
    }
  });

  it('keeps two desks with different secrets completely separate', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const deskA = await DeskPeer.connect(port, SECRET, 'Desk A');
    const deskB = await DeskPeer.connect(port, OTHER_SECRET, 'Desk B');
    try {
      const a = await pair(harness.base, await deskA.pairCode(), DEVICE_A);
      const b = await pair(harness.base, await deskB.pairCode(), DEVICE_B);
      expect(a.body).toMatchObject({ ok: true, desk: { name: 'Desk A' } });
      expect(b.body).toMatchObject({ ok: true, desk: { name: 'Desk B' } });

      const healthA = await fetch(`${harness.base}/api/health`, {
        headers: deviceHeaders(DEVICE_A, a.body.token!),
      });
      expect(await healthA.json()).toMatchObject({
        workspace: 'desk',
        desk: { name: 'Desk A', online: true },
      });
      const healthB = await fetch(`${harness.base}/api/health`, {
        headers: deviceHeaders(DEVICE_B, b.body.token!),
      });
      expect(await healthB.json()).toMatchObject({
        workspace: 'desk',
        desk: { name: 'Desk B', online: true },
      });

      const pendingA = fetch(`${harness.base}/api/inbox`, {
        headers: deviceHeaders(DEVICE_A, a.body.token!),
      });
      const answerA = await answerJson(deskA, pendingA, () => ({
        body: { items: [{ threadId: 'from-a' }], updatedAt: new Date().toISOString() },
      }));
      expect(await answerA.json()).toMatchObject({ items: [{ threadId: 'from-a' }] });
      // Desk B never saw desk A's request.
      await expect(deskB.next(() => true, 100)).rejects.toThrow(/Timed out/);
    } finally {
      await deskA.close();
      await deskB.close();
      await harness.close();
    }
  });

  it('cannot use one device token from another device id', async () => {
    const harness = await makeHarness();
    const port = (harness.server.address() as AddressInfo).port;
    const peer = await DeskPeer.connect(port);
    try {
      const pairing = await pair(harness.base, await peer.pairCode(), DEVICE_A);
      const token = pairing.body.token!;
      const health = await fetch(`${harness.base}/api/health`, {
        headers: deviceHeaders(DEVICE_B, token),
      });
      expect(await health.json()).toMatchObject({ workspace: 'sample' });
      const response = await fetch(`${harness.base}/api/inbox`, {
        headers: deviceHeaders(DEVICE_B, token),
      });
      expect(response.status).toBe(200);
      const inbox = (await response.json()) as { items: unknown[] };
      expect(inbox.items.length).toBeGreaterThan(0); // sample, not the desk
    } finally {
      await peer.close();
      await harness.close();
    }
  });
});
