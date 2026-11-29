import fs from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { assertLocalHttp, readEnv } from '../src/core/env.js';
import { startLocal } from '../src/index.js';

vi.mock('../src/core/loaders.js', async () => {
  const { FakeT3Client, FakeTelegramNotifier } = await import('../src/core/fakes.js');
  return {
    loadT3Client: async () => ({ client: new FakeT3Client([]), live: false }),
    loadTelegramNotifier: async () => ({ notifier: new FakeTelegramNotifier(), live: false }),
  };
});
vi.mock('../src/sources/index.js', async () => {
  const { T3ReviewSource } = await import('../src/sources/t3.js');
  return { createSources: (_env: unknown, t3: ConstructorParameters<typeof T3ReviewSource>[0]) =>
    ({ sources: [new T3ReviewSource(t3)], connectors: {} }) };
});

function hostStatus(port: number, host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/inbox', headers: { Host: host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
}

describe('live desk listener', () => {
  it('defaults to loopback and keeps authenticated HTTP separate from the internal app', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pinpoint-desk-http-'));
    const env = readEnv({
      PINPOINT_MODE: 'live', PINPOINT_DATA_DIR: dir, SPLITTER_PROVIDER: 'fixture',
      T3_PROJECTS: 'fixture',
    });
    const runtime = await startLocal({ ...env, port: 0 });
    try {
      if (!runtime.server.listening) await once(runtime.server, 'listening');
      const addr = runtime.server.address() as AddressInfo;
      const url = `http://127.0.0.1:${addr.port}`;
      expect(addr.address).toBe('127.0.0.1');
      expect((await fetch(url + '/api/inbox')).status).toBe(401);
      expect((await fetch(url + '/api/thread/fixture/live')).status).toBe(401);
      expect((await fetch(url + '/api/thread/fixture/message', { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(url + '/api/task', {
        method: 'POST', body: '{}', headers: { 'X-Pinpoint-Device': 'relay-fixture-device' },
      })).status).toBe(401);
      expect(await hostStatus(addr.port, 'unlisted.invalid')).toBe(403);
      expect((await runtime.app.request('/api/inbox')).status).toBe(200);
    } finally {
      await runtime.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown origins before dispatch even with a local access token', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pinpoint-desk-http-'));
    const token = randomBytes(32).toString('hex');
    const env = readEnv({
      PINPOINT_MODE: 'live', PINPOINT_DATA_DIR: dir, SPLITTER_PROVIDER: 'fixture',
      T3_PROJECTS: 'fixture', PINPOINT_HTTP_TOKEN: token,
    });
    const runtime = await startLocal({ ...env, port: 0 });
    try {
      if (!runtime.server.listening) await once(runtime.server, 'listening');
      const url = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}`;
      const auth = { authorization: `Bearer ${token}` };
      expect((await fetch(url + '/api/health', { headers: auth })).status).toBe(200);
      expect((await fetch(url + '/api/task', {
        method: 'POST', headers: { ...auth, origin: 'https://unlisted.invalid' }, body: '{}',
      })).status).toBe(403);
    } finally {
      await runtime.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('requires a generated-strength token to opt into a non-loopback live listener', () => {
    const config = { PINPOINT_MODE: 'live', PINPOINT_HOST: '0.0.0.0', T3_PROJECTS: 'fixture' };
    expect(() => assertLocalHttp(readEnv(config))).toThrow(/non-loopback live listener/);
    expect(() => assertLocalHttp(readEnv({ ...config, PINPOINT_HTTP_TOKEN: 'short' }))).toThrow(/32 random bytes/);
    expect(() => assertLocalHttp(readEnv({
      ...config, PINPOINT_HTTP_TOKEN: randomBytes(32).toString('hex'),
    }))).not.toThrow();
  });

  it('keeps demo fixtures isolated even when live integration settings are present', () => {
    const env = readEnv({
      PINPOINT_MODE: 'demo', PINPOINT_DECK_FIXTURE: 'private-fixture.json',
      T3_TOKEN: 'fixture-only', T3_URL: 'https://unlisted.invalid',
      TELEGRAM_BOT_TOKEN: 'fixture-only', NOTION_TOKEN: 'fixture-only',
      SPLITTER_PROVIDER: 'opencode',
    });
    expect(env).toMatchObject({
      deckFixture: '', t3Token: '', t3Url: '', telegramToken: '', notionToken: '', splitterProvider: 'fixture',
    });
    expect(env.dataDir).not.toBe(readEnv({ PINPOINT_MODE: 'live' }).dataDir);
  });
});
