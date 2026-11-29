import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppId, Deck } from '../../../shared/contract.js';
import { loadSampleWorkspace } from '../src/cloud/sample.js';
import { CloudService } from '../src/cloud/service.js';
import { DeckStore, publicDeck } from '../src/core/decks.js';
import { readEnv } from '../src/core/env.js';
import { FakeT3Client, FakeTelegramNotifier } from '../src/core/fakes.js';
import { ReviewStore } from '../src/core/reviews.js';
import { PinpointService } from '../src/core/service.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import type { AttentionSource, AttentionThread } from '../src/core/types.js';
import { createApp } from '../src/http/app.js';
import { createCloudApp } from '../src/http/cloudApp.js';
import type { ReviewSource } from '../src/sources/types.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-reading-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sourceText = 'Hello Mika,\r\n\r\nThe pilot is ready for the design partners.  The public launch follows their review.\n\nPlease keep the Friday noon handover. The rollout stays private until they confirm.';
const quote = 'The public launch follows their review.';
function deck(overrides: Partial<Deck> = {}): Deck {
  return {
    threadId: 'launch', sourceMessageId: 'output-v1', title: 'Launch review', attention: 'plan',
    headline: 'Read the launch update', createdAt: '2026-11-29T09:00:00.000Z', splitter: 'fixture',
    points: [{ id: 'p1', index: 1, kind: 'claim', glance: 'Public launch follows review', quote, anchor: 'private-notion-block-id' }],
    ...overrides,
  };
}

describe('source-grounded reading copy', () => {
  it('preserves the complete exact source, including unquoted context, spacing and line endings', () => {
    const output = publicDeck(deck(), { sourceMessageId: 'output-v1', text: sourceText });
    expect(output.sourceText).toBe(sourceText);
    expect(output.sourceText).toContain('Friday noon handover');
    expect(output.points[0]).not.toHaveProperty('anchor');
  });

  it('never reuses a cached or injected sourceText without a matching original snapshot', () => {
    const cached = deck({ sourceText: 'A different private output from an old cache.' });
    expect(publicDeck(cached)).not.toHaveProperty('sourceText');
    expect(publicDeck(cached, { sourceMessageId: 'output-v2', text: sourceText })).not.toHaveProperty('sourceText');
  });

  it('omits same-id content that no longer contains the reviewed quote instead of displaying a different revision', () => {
    expect(publicDeck(deck(), { sourceMessageId: 'output-v1', text: 'The public launch already happened.' })).not.toHaveProperty('sourceText');
  });

  it('does not silently truncate oversized originals or exceed the relay reading-copy budget', () => {
    expect(publicDeck(deck(), { sourceMessageId: 'output-v1', text: `${quote}\n${'a'.repeat(1024 * 1024)}` })).not.toHaveProperty('sourceText');
    expect(publicDeck(deck(), { sourceMessageId: 'output-v1', text: '' })).not.toHaveProperty('sourceText');
  });
});

function reviewSource(app: AppId): ReviewSource {
  const thread: AttentionThread = {
    threadId: `${app}:reading`, title: `${app} launch review`, project: 'Atlas', app,
    attention: app === 't3' ? 'plan' : 'report', updatedAt: '2026-11-29T09:00:00.000Z',
  };
  const source: AttentionSource = {
    sourceMessageId: `${app}:original-v1`, text: sourceText, app, kind: 'reply',
    evidence: { notes: [{ title: 'Private linked note', text: 'This is evidence, not the agent output.' }] },
    target: { name: 'Atlas', recipient: 'private-target@example.invalid' },
  };
  return {
    app,
    async listAttention() { return [thread]; },
    async getSource() { return { app, source }; },
    async deliver() { return { delivered: 'demo-log' }; },
  };
}

describe('GET deck source delivery', () => {
  it.each(['t3', 'notion', 'gmail'] as const)('delivers exact %s output through the ordinary local API without evidence/target metadata', async (appId) => {
    const dir = tempDir();
    const env = readEnv({ PINPOINT_MODE: 'demo', PINPOINT_DATA_DIR: dir });
    const service = new PinpointService({
      env, t3: new FakeT3Client([]), t3Live: false, telegram: new FakeTelegramNotifier(),
      splitter: createNaiveSplitter(), decks: new DeckStore(dir), reviews: new ReviewStore(dir),
      voice: { async transcribe() { return { text: '', via: 't3' }; } }, sources: [reviewSource(appId)],
    });
    cleanup.push(() => service.stop());
    await service.start(); await service.preload();
    const response = await createApp({ service }).request(`/api/deck/${appId}:reading`);
    expect(response.status).toBe(200);
    const result = await response.json() as Deck;
    expect(result.sourceText).toBe(sourceText);
    expect(result.sourceMessageId).toBe(`${appId}:original-v1`);
    expect(result).not.toHaveProperty('evidence');
    expect(result).not.toHaveProperty('target');
    expect(JSON.stringify(result)).not.toContain('private-target@example.invalid');
    expect(JSON.stringify(result)).not.toContain('This is evidence, not the agent output.');
    expect(result.points.every((point) => !('anchor' in point))).toBe(true);
  });

  it.each(['changed', 'unavailable'] as const)('keeps a review usable but omits a %s source snapshot', async (failure) => {
    const dir = tempDir();
    const env = readEnv({ PINPOINT_MODE: 'demo', PINPOINT_DATA_DIR: dir });
    const service = new PinpointService({
      env, t3: new FakeT3Client([]), t3Live: false, telegram: new FakeTelegramNotifier(),
      splitter: createNaiveSplitter(), decks: new DeckStore(dir), reviews: new ReviewStore(dir),
      voice: { async transcribe() { return { text: '', via: 't3' }; } }, sources: [reviewSource('t3')],
    });
    cleanup.push(() => service.stop());
    await service.start(); await service.preload();
    const inbox = (service as unknown as { inbox: { sourceForThread: (id: string) => Promise<AttentionSource> } }).inbox;
    const load = vi.spyOn(inbox, 'sourceForThread');
    if (failure === 'changed') load.mockResolvedValueOnce({ sourceMessageId: 't3:original-v2', text: sourceText, kind: 'reply' });
    else load.mockRejectedValueOnce(new Error('Source unavailable'));
    const response = await createApp({ service }).request('/api/deck/t3:reading');
    expect(response.status).toBe(200);
    const result = await response.json() as Deck;
    expect(result.sourceMessageId).toBe('t3:original-v1');
    expect(result.points.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('sourceText');
  });

  it('returns the matching source for cloud sample decks without adding linked metadata', async () => {
    const dir = tempDir();
    const env = readEnv({ PINPOINT_MODE: 'cloud', PINPOINT_DATA_DIR: dir });
    const sample = loadSampleWorkspace(env);
    const cloud = new CloudService({ env, sample, voice: { async transcribe() { return { text: '', via: 'whisper' }; } } });
    cleanup.push(() => cloud.stop());
    const app = createCloudApp({ cloud, log: () => undefined });
    for (const id of ['login-fix', 'launch-post', 'draft-priya']) {
      const response = await app.request(`/api/deck/${id}`, { headers: {
        'x-pinpoint-device': '11111111-1111-4111-8111-111111111111', 'x-pinpoint-sample': 'developer',
      } });
      expect(response.status).toBe(200);
      const result = await response.json() as Deck;
      const original = sample.byId.get(id)!.source;
      expect(result.sourceText).toBe(original.text);
      expect(result.sourceMessageId).toBe(original.sourceMessageId);
      expect(result.points.every((point) => !('anchor' in point))).toBe(true);
    }
  });
});
