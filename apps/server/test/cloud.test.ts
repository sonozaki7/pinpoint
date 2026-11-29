import type { Deck } from '../../../shared/contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceStore } from '../src/cloud/deviceStore.js';
import { CLOUD_MAX_AUDIO_BYTES } from '../src/cloud/limits.js';
import { loadSampleWorkspace } from '../src/cloud/sample.js';
import { CloudService } from '../src/cloud/service.js';
import { SampleDeviceWorkspace } from '../src/cloud/workspace.js';
import { readEnv, type Env } from '../src/core/env.js';
import { createCloudApp } from '../src/http/cloudApp.js';
import type { VoiceTranscriber } from '../src/voice/service.js';

const DEVICE_A = '11111111-1111-4111-8111-111111111111';
const DEVICE_B = '22222222-2222-4222-8222-222222222222';
const SERVER_VERSION = (
  JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

interface CloudContext {
  dir: string;
  env: Env;
  cloud: CloudService;
  app: ReturnType<typeof createCloudApp>;
}

const stubVoice: VoiceTranscriber = {
  async transcribe() {
    return { text: 'Keep everyone signed in', via: 'whisper' };
  },
};

async function makeCloudContext(options: {
  env?: Record<string, string>;
  voice?: VoiceTranscriber;
  log?: (line: string) => void;
} = {}): Promise<CloudContext> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pinpoint-cloud-'));
  const env = readEnv({
    PINPOINT_MODE: 'cloud',
    ...options.env,
    PINPOINT_DATA_DIR: dir,
  });
  const sample = loadSampleWorkspace(env);
  const cloud = new CloudService({
    env,
    sample,
    voice: options.voice ?? stubVoice,
  });
  const app = createCloudApp({
    cloud,
    log: options.log ?? (() => undefined),
  });
  return { dir, env, cloud, app };
}

async function cleanup(context: CloudContext): Promise<void> {
  context.cloud.stop();
  await fs.promises.rm(context.dir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 50,
  });
}

function headers(device = DEVICE_A, extra: Record<string, string> = {}): Record<string, string> {
  // The developer persona is the original four-thread sample these tests were written against.
  return { 'x-pinpoint-device': device, 'x-pinpoint-sample': 'developer', ...extra };
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

interface InboxBody {
  items: {
    threadId: string;
    title: string;
    attention: string;
    summary: string;
    deckReady: boolean;
    pointCount: number;
    draftNotes: number;
    app?: string;
    kind?: string;
  }[];
  status?: { needYou: number; working: number; doneToday: number };
  updatedAt: string;
}

/** The review items only: the "Since you looked" row has its own tests (cloud-final.test.ts). */
async function inbox(app: ReturnType<typeof createCloudApp>, device = DEVICE_A): Promise<InboxBody> {
  const response = await app.request('/api/inbox', { headers: headers(device) });
  expect(response.status).toBe(200);
  const body = await json<InboxBody>(response);
  return { ...body, items: body.items.filter((item) => item.kind !== 'catch-up') };
}

async function putNotes(
  app: ReturnType<typeof createCloudApp>,
  threadId: string,
  notes: unknown[],
  device = DEVICE_A,
): Promise<Response> {
  return app.request(`/api/review/${threadId}`, {
    method: 'PUT',
    headers: headers(device, { 'content-type': 'application/json' }),
    body: JSON.stringify({ notes }),
  });
}

async function send(
  app: ReturnType<typeof createCloudApp>,
  threadId: string,
  device = DEVICE_A,
): Promise<Response> {
  return app.request(`/api/review/${threadId}/send`, {
    method: 'POST',
    headers: headers(device, { 'content-type': 'application/json' }),
    body: '{}',
  });
}

async function voice(
  app: ReturnType<typeof createCloudApp>,
  bytes: number,
  device = DEVICE_A,
): Promise<Response> {
  return app.request('/api/voice', {
    method: 'POST',
    headers: headers(device, { 'content-type': 'application/octet-stream' }),
    body: Buffer.alloc(bytes),
  });
}

describe('cloud environment', () => {
  it('never reads T3, Telegram, splitter or API-key settings', () => {
    const env = readEnv({
      PINPOINT_MODE: 'cloud',
      PINPOINT_HOST: '0.0.0.0',
      PINPOINT_TRUST_PROXY: '1',
      PINPOINT_SAMPLE_REPLY_MS: '2500',
      WHISPER_THREADS: '9',
      T3_URL: 'https://t3.example.invalid',
      T3_TOKEN: 'do-not-read',
      T3_PROJECTS: 'private-project',
      TELEGRAM_BOT_TOKEN: 'do-not-read',
      TELEGRAM_CHAT_ID: '123',
      SPLITTER_PROVIDER: 'anthropic',
      SPLITTER_MODEL: 'model',
      ANTHROPIC_API_KEY: 'do-not-read',
      NOTION_TOKEN: 'do-not-read',
      NOTION_REVIEW_DB: 'do-not-read',
      GMAIL_DRAFTS_QUERY: 'label:private',
      PINPOINT_ALLOWED_ORIGINS: 'https://evil.example',
    });
    expect(env.mode).toBe('cloud');
    expect(env.host).toBe('0.0.0.0');
    expect(env.trustedProxyPeer).toBe(''); // the old flag no longer trusts forwarding headers
    expect(env.sampleReplyMs).toBe(2500);
    expect(env.whisperThreads).toBe(9);
    expect(env.t3Url).toBe('');
    expect(env.t3Token).toBe('');
    expect(env.t3Projects).toEqual([]);
    expect(env.telegramToken).toBe('');
    expect(env.telegramChatId).toBe('');
    expect(env.splitterProvider).toBe('fixture');
    expect(env.anthropicKey).toBe('');
    expect(env.notionToken).toBe('');
    expect(env.notionReviewDb).toBe('');
    expect(env.gmailDraftsQuery).toBe('label:pinpoint');
    expect(env.allowedOrigins).toEqual([]);
  });
});

describe('cloud HTTP surface', () => {
  it('GET /api/health is public and reports the cloud sample shape', async () => {
    const context = await makeCloudContext();
    try {
      const response = await context.app.request('/api/health');
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({
        ok: true,
        mode: 'cloud',
        t3: 'off',
        telegram: 'off',
        splitter: 'fixture',
        version: SERVER_VERSION,
        workspace: 'sample',
        pairing: true,
      });
    } finally {
      await cleanup(context);
    }
  });

  it('requires a UUID device header on every /api route except health', async () => {
    const context = await makeCloudContext();
    try {
      const missing = await context.app.request('/api/inbox');
      expect(missing.status).toBe(400);
      expect(await json(missing)).toMatchObject({ code: 'bad_request' });

      const invalid = await context.app.request('/api/inbox', {
        headers: { 'x-pinpoint-device': 'not-a-uuid' },
      });
      expect(invalid.status).toBe(400);

      const empty = await context.app.request('/api/review/login-fix');
      expect(empty.status).toBe(400);

      const health = await context.app.request('/api/health');
      expect(health.status).toBe(200);
    } finally {
      await cleanup(context);
    }
  });

  it('answers allow-listed preflight for phone WebViews with the cloud CORS headers', async () => {
    const context = await makeCloudContext();
    try {
      const response = await context.app.request('/api/inbox', {
        method: 'OPTIONS',
        headers: {
          origin: 'null',
          'access-control-request-method': 'GET',
          'access-control-request-headers':
            'content-type, x-pinpoint-device, x-pinpoint-token',
        },
      });
      expect(response.status).toBe(204);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      const methods = response.headers.get('access-control-allow-methods') ?? '';
      for (const method of ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS']) {
        expect(methods).toContain(method);
      }
      const allowed = (response.headers.get('access-control-allow-headers') ?? '').toLowerCase();
      expect(allowed).toContain('x-pinpoint-device');
      expect(allowed).toContain('x-pinpoint-token');
      expect(allowed).toContain('content-type');
      expect(response.headers.get('access-control-max-age')).toBe('600');
      expect(response.headers.get('access-control-allow-credentials')).toBeNull();

      const actual = await context.app.request('/api/health', {
        headers: { origin: 'null' },
      });
      expect(actual.headers.get('access-control-allow-origin')).toBe('*');
    } finally {
      await cleanup(context);
    }
  });

  it('lists the sample workspace in the shared inbox order with ready fixture decks', async () => {
    const context = await makeCloudContext();
    try {
      const first = await inbox(context.app);
      expect(first.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);
      expect(first.items.every((item) => item.deckReady)).toBe(true);
      expect(first.items.find((item) => item.threadId === 'login-fix')).toMatchObject({
        attention: 'plan',
        summary: '7 steps · 1 needs you',
        pointCount: 7,
      });
      expect(first.items.find((item) => item.threadId === 'launch-post')).toMatchObject({
        app: 'notion',
        summary: '7 points · 1 needs you',
        pointCount: 7,
      });
      expect(first.items.find((item) => item.threadId === 'draft-priya')).toMatchObject({
        app: 'gmail',
        summary: '6 lines · 1 needs you',
        pointCount: 6,
      });

      const deck = await context.app.request('/api/deck/login-fix', {
        headers: headers(),
      });
      expect(deck.status).toBe(200);
      const body = await json<{ points: unknown[]; splitter: string }>(deck);
      expect(body.points).toHaveLength(7);
      expect(body.splitter).toBe('fixture');

      const draft = await context.app.request('/api/deck/draft-priya', {
        headers: headers(),
      });
      const draftDeck = await json<{
        points: { kind: string; quote: string; flag?: string }[];
      }>(draft);
      expect(draftDeck.points).toHaveLength(6);
      expect(draftDeck.points.every((point) => point.kind === 'draft')).toBe(true);
      expect(draftDeck.points.find((point) => point.flag)).toMatchObject({
        flag: 'notes say net-45',
      });

      const page = await context.app.request('/api/deck/launch-post', {
        headers: headers(),
      });
      const pageDeck = await json<{ points: { anchor?: string; flag?: string }[] }>(page);
      expect(pageDeck.points.find((point) => point.flag)?.flag).toBe('check this');
      // Block anchors are server-side only; the glasses deck must not carry them.
      expect(pageDeck.points.every((point) => point.anchor === undefined)).toBe(true);
    } finally {
      await cleanup(context);
    }
  });

  it('keeps drafts, sent state and agent replies isolated per device', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers();
    try {
      const saved = await putNotes(context.app, 'login-fix', [
        { pointId: 'p4', verdict: 'object', text: 'No, migrate sessions.' },
      ]);
      expect(saved.status).toBe(200);

      const a = await inbox(context.app, DEVICE_A);
      const b = await inbox(context.app, DEVICE_B);
      expect(a.items.find((item) => item.threadId === 'login-fix')?.draftNotes).toBe(1);
      expect(b.items.find((item) => item.threadId === 'login-fix')?.draftNotes).toBe(0);

      const sent = await send(context.app, 'login-fix', DEVICE_A);
      expect(sent.status).toBe(200);
      expect((await inbox(context.app, DEVICE_A)).items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'draft-priya',
        'launch-post',
      ]);
      // Device B still has its own untouched inbox.
      expect((await inbox(context.app, DEVICE_B)).items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);

      await vi.advanceTimersByTimeAsync(5_000);
      const aReply = await inbox(context.app, DEVICE_A);
      // Objecting to a plan step brings the plan back revised, only that step marked changed.
      expect(aReply.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);
      expect(aReply.items.find((item) => item.threadId === 'login-fix')).toMatchObject({
        attention: 'plan',
        summary: '7 steps · 1 needs you',
        changed: 1,
      });
      const bStill = await inbox(context.app, DEVICE_B);
      expect(bStill.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);
      expect(bStill.items.find((item) => item.threadId === 'login-fix')?.attention).toBe('plan');
    } finally {
      vi.useRealTimers();
      await cleanup(context);
    }
  });

  it('caps JSON bodies at 64 KB in cloud mode', async () => {
    const context = await makeCloudContext();
    try {
      const response = await context.app.request('/api/review/login-fix', {
        method: 'PUT',
        headers: headers(DEVICE_A, { 'content-type': 'application/json' }),
        body: JSON.stringify({ notes: [], padding: 'x'.repeat(70 * 1024) }),
      });
      expect(response.status).toBe(413);
      expect(await json(response)).toMatchObject({ code: 'too_large' });
    } finally {
      await cleanup(context);
    }
  });

  it('writes one log line per request without the full device id', async () => {
    const lines: string[] = [];
    const context = await makeCloudContext({ log: (line) => lines.push(line) });
    try {
      await context.app.request('/api/health');
      await context.app.request('/api/inbox', { headers: headers() });
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^\[cloud\] GET \/api\/health 200 \d+ms device=-$/);
      expect(lines[1]).toMatch(/^\[cloud\] GET \/api\/inbox 200 \d+ms device=[0-9a-f]{8}$/);
      expect(lines[1]).not.toContain(DEVICE_A);
    } finally {
      await cleanup(context);
    }
  });

  it('rate-limits a device at 120 requests per minute with Retry-After', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers();
    try {
      for (let index = 0; index < 120; index += 1) {
        const response = await context.app.request('/api/inbox', { headers: headers() });
        expect(response.status).toBe(200);
      }
      const limited = await context.app.request('/api/inbox', { headers: headers() });
      expect(limited.status).toBe(429);
      expect(await json(limited)).toMatchObject({ code: 'rate_limited' });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(limited.headers.get('access-control-allow-origin')).toBe('*');

      await vi.advanceTimersByTimeAsync(60_000);
      const allowed = await context.app.request('/api/inbox', { headers: headers() });
      expect(allowed.status).toBe(200);
    } finally {
      vi.useRealTimers();
      await cleanup(context);
    }
  });

  it('returns an empty inbox after every sample thread has been sent', async () => {
    const context = await makeCloudContext();
    try {
      for (const threadId of ['login-fix', 'payment-upgrade', 'launch-post', 'draft-priya']) {
        const response = await send(context.app, threadId);
        expect(response.status).toBe(200);
        expect(await json(response)).toMatchObject({ ok: true, delivered: 'sample' });
      }
      expect((await inbox(context.app)).items).toEqual([]);
    } finally {
      await cleanup(context);
    }
  });
});

describe('cloud sample send and agent reply', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the composed review, removes the thread and replies after the delay', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers();
    try {
      const saved = await putNotes(context.app, 'login-fix', [
        {
          pointId: 'p4',
          verdict: 'note',
          text: "Don't sign everyone out. Just fix the broken logins.",
        },
      ]);
      expect(saved.status).toBe(200);

      const response = await send(context.app, 'login-fix');
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ ok: true, delivered: 'sample' });

      let current = await inbox(context.app);
      expect(current.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'draft-priya',
        'launch-post',
      ]);

      await vi.advanceTimersByTimeAsync(4_999);
      current = await inbox(context.app);
      expect(current.items).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(1);
      current = await inbox(context.app);
      expect(current.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);
      const replyItem = current.items.find((item) => item.threadId === 'login-fix')!;
      expect(replyItem).toMatchObject({
        title: 'login-fix',
        attention: 'report',
        summary: 'agent replied',
        deckReady: true,
      });
      expect(replyItem.pointCount).toBeGreaterThanOrEqual(1);
      expect(replyItem.pointCount).toBeLessThanOrEqual(4);

      const deckResponse = await context.app.request('/api/deck/login-fix', {
        headers: headers(),
      });
      expect(deckResponse.status).toBe(200);
      const deck = await json<{
        attention: string;
        points: { id: string; quote: string; glance: string }[];
      }>(deckResponse);
      expect(deck.attention).toBe('report');

      const workspace = context.cloud.workspaceFor(DEVICE_A, 'developer') as SampleDeviceWorkspace;
      const source = workspace.sourceForThread('login-fix');
      expect(source.kind).toBe('reply');
      expect(source.text).toBe(
        "Thanks. I'll apply your review. Step 4: Don't sign everyone out. Just fix the broken logins. " +
          'Everything else goes ahead as planned.',
      );
      for (const point of deck.points) {
        expect(source.text.includes(point.quote)).toBe(true);
        expect(point.glance.length).toBeLessThanOrEqual(44);
        expect(/^[\x20-\x7e]+$/.test(point.glance)).toBe(true);
      }

      // The reply opens and reviews like any other item.
      const replySaved = await putNotes(context.app, 'login-fix', [
        { pointId: deck.points[0]!.id, verdict: 'note', text: 'Good, ship it.' },
      ]);
      expect(replySaved.status).toBe(200);
      const replyPreview = await context.app.request('/api/review/login-fix/preview', {
        method: 'POST',
        headers: headers(),
      });
      expect(replyPreview.status).toBe(200);
      expect(
        ((await json<{ message: string }>(replyPreview)).message),
      ).toContain('Good, ship it.');

      // Sending the sample reply just clears it; nothing comes back.
      const replySend = await send(context.app, 'login-fix');
      expect(replySend.status).toBe(200);
      expect((await inbox(context.app)).items).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await inbox(context.app)).items).toHaveLength(3);
    } finally {
      await cleanup(context);
    }
  });

  it('answers a question with the chosen option', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers();
    try {
      const saved = await putNotes(context.app, 'payment-upgrade', [
        { pointId: 'p1', verdict: 'answer', option: 'Wait until Monday' },
      ]);
      expect(saved.status).toBe(200);

      const response = await send(context.app, 'payment-upgrade');
      expect(await json(response)).toEqual({ ok: true, delivered: 'sample' });
      await vi.advanceTimersByTimeAsync(5_000);

      const workspace = context.cloud.workspaceFor(DEVICE_A, 'developer') as SampleDeviceWorkspace;
      const source = workspace.sourceForThread('payment-upgrade');
      expect(source.kind).toBe('reply');
      expect(source.text).toBe("Thanks. I'll wait until Monday.");

      const deckResponse = await context.app.request('/api/deck/payment-upgrade', {
        headers: headers(),
      });
      const deck = await json<{ points: { quote: string }[] }>(deckResponse);
      expect(deck.points.length).toBeGreaterThanOrEqual(1);
      expect(deck.points.length).toBeLessThanOrEqual(4);
      for (const point of deck.points) {
        expect(source.text.includes(point.quote)).toBe(true);
      }
    } finally {
      await cleanup(context);
    }
  });

  it('edits a Gmail draft sentence in place, saves it and sends a sample receipt', async () => {
    const context = await makeCloudContext();
    try {
      const response = await context.app.request('/api/edit/draft-priya', {
        method: 'POST',
        headers: headers(DEVICE_A, { 'content-type': 'application/json' }),
        body: JSON.stringify({ pointId: 'p2', text: 'Net-45, not net-60.' }),
      });
      expect(response.status).toBe(200);
      expect(await json(response)).toMatchObject({
        ok: true,
        pointId: 'p2',
        before: "We're happy to agree to net-60 payment terms.",
        after: "We're happy to agree to net-45 payment terms.",
        method: 'replace',
      });

      const saved = await context.app.request('/api/review/draft-priya', {
        headers: headers(),
      });
      const draft = await json<{ notes: { pointId: string; after?: string }[] }>(saved);
      expect(draft.notes).toHaveLength(1);
      expect(draft.notes[0]).toMatchObject({
        pointId: 'p2',
        after: "We're happy to agree to net-45 payment terms.",
      });

      const sent = await send(context.app, 'draft-priya');
      expect(sent.status).toBe(200);
      const result = await json<{
        ok: boolean;
        delivered: string;
        receipt?: { lines: { app: string; text: string; ok: boolean; link?: string }[] };
      }>(sent);
      expect(result).toMatchObject({ ok: true, delivered: 'sample' });
      expect(result.receipt?.lines).toHaveLength(1);
      expect(result.receipt?.lines[0]).toMatchObject({
        app: 'gmail',
        text: 'Sent to Priya (sample)',
        ok: true,
      });
      expect(result.receipt?.lines[0].link).toContain('#drafts/');
      expect((await inbox(context.app)).items.map((item) => item.threadId)).not.toContain(
        'draft-priya',
      );
    } finally {
      await cleanup(context);
    }
  });

  it('returns a Notion comment and status receipt for the sample page', async () => {
    const context = await makeCloudContext();
    try {
      await putNotes(context.app, 'launch-post', [
        {
          pointId: 'p4',
          verdict: 'object',
          text: 'Not everyone today. Say 10% today and everyone by Friday.',
        },
      ]);
      const sent = await send(context.app, 'launch-post');
      expect(sent.status).toBe(200);
      const result = await json<{
        ok: boolean;
        delivered: string;
        receipt?: { lines: { app: string; text: string; ok: boolean }[] };
      }>(sent);
      expect(result).toMatchObject({ ok: true, delivered: 'sample' });
      expect(result.receipt?.lines.map((line) => line.text)).toEqual([
        '1 comment on Launch post (sample)',
        'Status: Changes requested (sample)',
      ]);
      expect(result.receipt?.lines.every((line) => line.app === 'notion')).toBe(true);
      expect((await inbox(context.app)).items.map((item) => item.threadId)).not.toContain(
        'launch-post',
      );
    } finally {
      await cleanup(context);
    }
  });
});

describe('cloud sample reset', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('restores the starting workspace and clears drafts, replies and pending timers', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers();
    try {
      const initial = await inbox(context.app);
      expect(initial.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);

      await putNotes(context.app, 'payment-upgrade', [
        { pointId: 'p1', verdict: 'answer', option: 'Wait until Monday' },
      ]);
      await send(context.app, 'login-fix');
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await inbox(context.app)).items).toHaveLength(4);

      const reset = await context.app.request('/api/sample/reset', {
        method: 'POST',
        headers: headers(),
      });
      expect(reset.status).toBe(204);
      expect(await reset.text()).toBe('');

      const restored = await inbox(context.app);
      expect(restored.items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);
      expect(restored.items.find((item) => item.threadId === 'login-fix')).toMatchObject({
        attention: 'plan',
        summary: '7 steps · 1 needs you',
        draftNotes: 0,
      });
      expect(restored.items.every((item) => item.draftNotes === 0)).toBe(true);

      // A reply scheduled before reset must never appear.
      await send(context.app, 'login-fix');
      const secondReset = await context.app.request('/api/sample/reset', {
        method: 'POST',
        headers: headers(),
      });
      expect(secondReset.status).toBe(204);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await inbox(context.app)).items.map((item) => item.threadId)).toEqual([
        'payment-upgrade',
        'login-fix',
        'draft-priya',
        'launch-post',
      ]);
    } finally {
      await cleanup(context);
    }
  });
});

describe('cloud voice limits', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects audio over 960,000 bytes with 413', async () => {
    const context = await makeCloudContext();
    try {
      const response = await voice(context.app, CLOUD_MAX_AUDIO_BYTES + 1);
      expect(response.status).toBe(413);
      expect(await json(response)).toMatchObject({ code: 'too_large' });
    } finally {
      await cleanup(context);
    }
  });

  it('accepts 30 s exactly and rate-limits the 21st voice request per minute', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers();
    try {
      const exact = await voice(context.app, CLOUD_MAX_AUDIO_BYTES);
      expect(exact.status).toBe(200);
      for (let index = 0; index < 19; index += 1) {
        expect((await voice(context.app, 160)).status).toBe(200);
      }

      const limited = await voice(context.app, 160);
      expect(limited.status).toBe(429);
      expect(await json(limited)).toMatchObject({ code: 'rate_limited' });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect((await voice(context.app, 160)).status).toBe(200);
    } finally {
      await cleanup(context);
    }
  });

  it('queues a third transcription and returns 503 with Retry-After after 20 s', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    let twoEntered!: () => void;
    const bothRunning = new Promise<void>((resolve) => {
      twoEntered = resolve;
    });
    const voiceStub: VoiceTranscriber = {
      async transcribe() {
        entered += 1;
        if (entered === 2) twoEntered();
        await gate;
        return { text: 'No, keep everyone signed in', via: 'whisper' };
      },
    };
    const context = await makeCloudContext({ voice: voiceStub });
    vi.useFakeTimers();
    try {
      const first = voice(context.app, 160);
      const second = voice(context.app, 160);
      await bothRunning;
      const third = voice(context.app, 160);

      await vi.advanceTimersByTimeAsync(20_000);
      const rejected = await third;
      expect(rejected.status).toBe(503);
      expect(await json(rejected)).toMatchObject({ code: 'busy' });
      expect(rejected.headers.get('retry-after')).toBe('5');

      release();
      const [firstResponse, secondResponse] = await Promise.all([first, second]);
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
    } finally {
      release();
      await cleanup(context);
    }
  });
});

describe('DeviceStore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops the least recently used device past the cap', () => {
    vi.useFakeTimers();
    let next = 0;
    const store = new DeviceStore<{ n: number }>({
      maxDevices: 3,
      ttlMs: 1_000,
      create: () => ({ n: next++ }),
    });
    const a = store.get('a');
    store.get('b');
    store.get('c');
    expect(store.get('a')).toBe(a); // touch a, so b is now oldest
    store.get('d');
    expect(store.size).toBe(3);
    expect(store.has('a')).toBe(true);
    expect(store.has('b')).toBe(false);
    expect(store.has('c')).toBe(true);
    expect(store.has('d')).toBe(true);
  });

  it('treats a device idle for more than seven days as new and disposes the old state', () => {
    vi.useFakeTimers();
    const DAY = 24 * 60 * 60 * 1_000;
    const TTL = 7 * DAY;
    vi.setSystemTime(1_000_000);
    let next = 0;
    let disposed = 0;
    const store = new DeviceStore<{ n: number }>({
      maxDevices: 10,
      ttlMs: TTL,
      create: () => ({ n: next++ }),
      dispose: () => {
        disposed += 1;
      },
    });
    const first = store.get('a');
    vi.setSystemTime(1_000_000 + TTL);
    expect(store.get('a')).toBe(first);

    vi.setSystemTime(1_000_000 + 2 * TTL + 1);
    const second = store.get('a');
    expect(second).not.toBe(first);
    expect(disposed).toBe(1);
  });
});


describe('sample review versions', () => {
  it.each(['mixed', 'developer', 'everyday'])('supports full versioned and legacy reviews in %s', async (persona) => {
    const context = await makeCloudContext();
    const h = headers(DEVICE_A, { 'x-pinpoint-sample': persona, 'Content-Type': 'application/json' });
    const call = (route: string, method = 'GET', body?: unknown) => context.app.request(route, {
      headers: h, method, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const inboxItems = async () => (await json<InboxBody>(await call('/api/inbox'))).items;
    try {
      const items = await inboxItems();
      const reviewed = new Set<string>();
      for (const item of items) {
        const id = encodeURIComponent(item.threadId);
        const deck = await json<Deck>(await call('/api/deck/' + id));
        expect(deck.sourceVersion).toMatch(/^[a-f0-9]{64}$/);
        const app = item.app ?? 't3';
        if (item.kind === 'catch-up' || item.attention === 'question' || reviewed.has(app)) continue;
        expect(deck.sourceText).toBeTruthy();
        const sentence = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(deck.sourceText!)]
          .find((seg) => seg.segment.trim().length >= 10)!;
        const quote = sentence.segment.trim();
        const start = sentence.index + sentence.segment.indexOf(quote);
        const pointId = `s:${start}-${start + quote.length}`;
        const version = { sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion };
        const note = { pointId, quote, text: 'Fixture sentence note', verdict: 'note' };
        if (app === 'gmail') {
          // Starting from the edit directly must store the version for preview.
          const result = await call('/api/edit/' + id, 'POST', { ...version, pointId, quote, text: 'say This is the edited sample sentence.' });
          expect(result.status).toBe(200);
          expect(await json(result)).toMatchObject({ ok: true, after: 'This is the edited sample sentence.' });
        } else {
          const save = await call('/api/review/' + id, 'PUT', { ...version, notes: [note] });
          expect(save.status, JSON.stringify(await save.clone().json())).toBe(200);
        }
        expect(await json(await call('/api/review/' + id))).toMatchObject({
          ...version, notes: [{ pointId, quote }],
        });
        expect((await call('/api/review/' + id + '/preview', 'POST', { ...version, sourceVersion: 'stale' })).status).toBe(409);
        expect((await call('/api/review/' + id + '/preview', 'POST', version)).status).toBe(200);
        expect((await call('/api/review/' + id + '/send', 'POST', { ...version, sourceVersion: 'stale' })).status).toBe(409);
        const send = await call('/api/review/' + id + '/send', 'POST', version);
        expect(send.status).toBe(200);
        expect(await json(send)).toMatchObject({ ok: true, delivered: 'sample' });
        reviewed.add(app);
      }
      expect([...reviewed].sort()).toEqual(['gmail', 'notion', 't3']);

      expect((await call('/api/sample/reset', 'POST')).status).toBe(204);
      const restored = await inboxItems();
      expect(restored.map((item) => item.threadId)).toEqual(items.map((item) => item.threadId));
      for (const item of restored) {
        const id = encodeURIComponent(item.threadId);
        const deck = await json<Deck>(await call('/api/deck/' + id));
        const point = deck.points.find((candidate) => candidate.kind === 'question') ?? deck.points[0]!;
        const note = point.options?.length ? { pointId: point.id, verdict: 'answer', option: point.options[0] } :
          { pointId: point.id, verdict: 'note', text: 'Legacy sample point' };
        expect((await call('/api/review/' + id, 'PUT', { notes: [note] })).status).toBe(200);
        expect((await call('/api/review/' + id + '/preview', 'POST', {})).status).toBe(200);
        expect(await json(await call('/api/review/' + id + '/send', 'POST', {}))).toMatchObject({
          ok: true, delivered: 'sample',
        });
      }
      expect((await call('/api/sample/reset', 'POST')).status).toBe(204);
    } finally {
      await cleanup(context);
    }
  });

  it('requires control keys and the current approval version and returns the exact saved result for a retry', async () => {
    const context = await makeCloudContext();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const h = headers(DEVICE_A, { 'content-type': 'application/json' });
      const deck = await json<Deck>(await context.app.request('/api/deck/login-fix', { headers: h }));
      const call = (body: Record<string, unknown>, key?: string) => context.app.request('/api/thread/login-fix/message', {
        method: 'POST', headers: { ...h, ...(key ? { 'Idempotency-Key': key } : {}) }, body: JSON.stringify(body),
      });
      const approve = { intent: 'approve', expectedMessageId: deck.sourceMessageId, expectedSourceVersion: deck.sourceVersion };
      expect((await call(approve)).status).toBe(400);
      expect((await call({ intent: 'reply', text: 'Sample' })).status).toBe(400);
      expect((await call({ intent: 'steer', text: 'Sample', expectedRunId: 'sample-run' })).status).toBe(400);
      expect((await call({ intent: 'approve', expectedMessageId: deck.sourceMessageId }, 'missing')).status).toBe(409);
      expect((await call({ ...approve, expectedSourceVersion: 'stale' }, 'stale')).status).toBe(409);
      const initial = await json(await call(approve, 'approve'));
      expect(initial).toMatchObject({ ok: true, delivered: 'sample' });
      expect(await json(await call(approve, 'approve'))).toEqual(initial);
      expect(await json(await call(approve, 'again'))).toMatchObject({ ok: false, delivered: 'sample', error: 'Already approved. Nothing sent.' });
      vi.setSystemTime(Date.now() + 61_000); // same workspace, next request window
      for (const intent of ['reply', 'steer']) {
        const input = { intent, text: 'Synthetic', ...(intent === 'steer' ? { expectedRunId: 'sample-run' } : {}) };
        const result = await json(await call(input, intent));
        expect(result).toMatchObject({ delivered: 'sample' });
        expect(await json(await call(input, intent))).toEqual(result);
        expect((await call({ ...input, text: 'Different' }, intent)).status).toBe(409);
      }
      await context.app.request('/api/sample/reset', { method: 'POST', headers: h });
      expect((await call(approve, 'before-reset')).status).toBe(409);
    } finally {
      vi.useRealTimers();
      await cleanup(context);
    }
  });
});


it('returns the exact keyed sample review receipt on a repeat, even after the item has left the inbox', async () => {
  const context = await makeCloudContext();
  try {
    const h = headers(DEVICE_A, {'Idempotency-Key':'sample-review'});
    const send = () => context.app.request('/api/review/draft-priya/send',{method:'POST',headers:h});
    const first = await send();
    expect(first.status).toBe(200);
    const receipt = await first.json();
    const second = await send();
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(receipt);
    expect((await context.app.request('/api/sample/reset',{method:'POST',headers:h})).status).toBe(204);
    expect(await (await send()).json()).toEqual(receipt);
    const inbox = await (await context.app.request('/api/inbox',{headers:h})).json();
    expect(inbox.items).toEqual(expect.arrayContaining([expect.objectContaining({threadId:'draft-priya'})]));
  } finally { await cleanup(context); }
});
