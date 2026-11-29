import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReviewDraft } from '../../../shared/contract.js';
import { ReviewStore } from '../src/core/reviews.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-durable-review-'));
  dirs.push(dir);
  return { dir, store: new ReviewStore(dir) };
}
function draft(revision: string, text: string): ReviewDraft {
  return { threadId: 'readiness', sourceMessageId: 'answer-v1', sourceVersion: 'exact-v1',
    revision, notes: [{ pointId: 'p1', verdict: 'note', text }], seen: ['p1'], updatedAt: new Date(0).toISOString() };
}

describe('durable review acknowledgement', () => {
  it('rejects a first autosave when its storage directory is unavailable instead of acknowledging memory only', async () => {
    const {dir, store} = fixture();
    fs.rmdirSync(path.join(dir, 'reviews'));
    fs.writeFileSync(path.join(dir, 'reviews'), 'not a directory');
    await expect(store.put(draft('r1', 'Keep this pending locally.'))).rejects.toMatchObject({status:503, code:'save_failed'});
    expect(await store.get('readiness')).toBeNull();
    expect(await new ReviewStore(dir).get('readiness')).toBeNull();
  });

  it('retains the prior committed revision in memory and after restart if atomic replacement fails', async () => {
    const {dir, store} = fixture();
    const original = draft('r1', 'Previously saved words.');
    await store.put(original);
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('simulated full or read-only disk'));
    await expect(store.put(draft('r2', 'New unsaved words.'))).rejects.toMatchObject({status:503, code:'save_failed'});
    expect(await store.get('readiness')).toEqual(original);
    expect(await new ReviewStore(dir).get('readiness')).toEqual(original);
    expect(fs.readdirSync(path.join(dir, 'reviews'))).toEqual(['readiness.json']);
    await store.put(draft('r2', 'New unsaved words.'));
    expect((await new ReviewStore(dir).get('readiness'))?.revision).toBe('r2');
  });

  it('does not let a caller mutate the committed cache through the returned draft', async () => {
    const {dir, store} = fixture();
    const original = draft('r1', 'Saved words.');
    const response = await store.put(original);
    response.notes[0]!.text = 'Not committed';
    response.seen.push('p2');
    expect(await store.get('readiness')).toEqual(original);
    expect(await new ReviewStore(dir).get('readiness')).toEqual(original);
  });
});
