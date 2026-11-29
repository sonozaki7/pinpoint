import { expect, it } from 'vitest';
import { DeskHub, type DeskSocket } from '../src/cloud/deskHub.js';
import { PairingStore } from '../src/cloud/pairing.js';
import { loadSampleWorkspace } from '../src/cloud/sample.js';
import { SampleDeviceWorkspace } from '../src/cloud/workspace.js';
import { readEnv } from '../src/core/env.js';

function socket() {
  let onMessage: ((data: string) => void) | undefined;
  let onClose: (() => void) | undefined;
  let open = true;
  return {
    send: () => undefined, isOpen: () => open,
    onMessage: (handler) => { onMessage = handler; },
    onClose: (handler) => { onClose = handler; },
    close: () => { open = false; onClose?.(); },
    greet: () => onMessage?.(JSON.stringify({ type: 'hello', name: 'Fixture' })),
  } satisfies DeskSocket & { greet(): void };
}

it('recovers a full desk registry after the unpaired desk disconnects', () => {
  let now = 0;
  const hub = new DeskHub({ maxDesks: 1, now: () => now, log: () => undefined });
  const old = socket();
  try {
    expect(hub.attach('old', old)).toBe(true);
    old.greet();
    old.close();
    now = 600_000;
    expect(hub.attach('new', socket())).toBe(true);
  } finally { hub.stop(); }
});

it('reports a sample answer as working, then includes the selected sentence feedback', async () => {
  const sample = new SampleDeviceWorkspace({ sample: loadSampleWorkspace(readEnv({})), persona: 'developer', replyMs: 10 });
  const id = 'login-fix';
  try {
    const deck = sample.getDeck(id);
    const quote = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(deck.sourceText!)]
      .find((part) => part.segment.trim().length > 10)!;
    const text = quote.segment.trim();
    const start = quote.index + quote.segment.indexOf(text);
    sample.putDraft(id, { sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
      notes: [{ pointId: `s:${start}-${start+text.length}`, quote:text, verdict:'object', text:'Keep the fixture cookie.' }] });
    await sample.send(id);
    expect(sample.threadLive(id).state).toBe('working');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sample.getDeck(id).sourceText).toContain('Keep the fixture cookie');
  } finally { sample.dispose(); }
});

it('keeps paired desks and live codes at capacity, and exempts reconnects from registration limits', () => {
  let now = 0;
  const hub = new DeskHub({ maxDesks: 3, maxNewDesksPerIp: 1, disconnectGraceMs: 1000,
    now: () => now, log: () => undefined });
  try {
    const first = socket();
    expect(hub.attach('paired', first, 'visitor-a')).toBe(true);
    first.greet();
    const code = hub.pairing.createCode('paired');
    const paired = hub.pair({ deviceId:'paired-fixture', ip:'setup', code:code.code });
    expect(paired.ok).toBe(true);
    first.close();
    expect(hub.attach('over-limit', socket(), 'visitor-a')).toBe(false);
    expect(hub.attach('paired', socket(), 'visitor-a')).toBe(true);
    const codeHolder = socket();
    expect(hub.attach('code-holder', codeHolder, 'visitor-b')).toBe(true);
    codeHolder.greet();
    hub.pairing.createCode('code-holder');
    codeHolder.close();
    const unused = socket();
    expect(hub.attach('unused', unused, 'visitor-c')).toBe(true);
    unused.greet();
    expect(hub.attach('at-cap', socket(), 'visitor-d')).toBe(false);
    unused.close();
    expect(hub.sweep()).toBe(0);
    now = 2_000;
    expect(hub.sweep()).toBe(1);
    expect(hub.attach('next', socket(), 'visitor-e')).toBe(true);
    expect(hub.check('paired-fixture', paired.token)?.online).toBe(false);
    now = 601_000;
    expect(hub.sweep()).toBe(1); // expired code, never the paired desk
    expect(hub.check('paired-fixture', paired.token)).not.toBeNull();
  } finally { hub.stop(); }
});

it('bounds retained seen ids and completed sample tasks', async () => {
  const sample = new SampleDeviceWorkspace({ sample:loadSampleWorkspace(readEnv({})),
    persona:'developer', replyMs:0, taskMs:0 });
  try {
    for (let pass = 0; pass < 4; pass++) {
      sample.putDraft('login-fix', { seen:Array.from({length:100}, (_, n) => `seen-${pass}-${n}`) });
    }
    expect(sample.getDraft('login-fix').seen.length).toBe(128);
    expect(sample.getDraft('login-fix').seen).toContain('seen-3-99');
    expect(sample.getDraft('login-fix').seen).not.toContain('seen-0-0');
    for (let n = 0; n < 17; n++) {
      expect((await sample.task('Check sample workflow ' + n)).ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const finished = (await sample.listInbox()).items.filter((item) => item.threadId.startsWith('sample-task-'));
    expect(finished).toHaveLength(12);
    expect(finished.some((item) => item.threadId === 'sample-task-1')).toBe(false);
  } finally { sample.dispose(); }
});


it('does not evict a paired device to admit a new pairing when token storage is full', () => {
  const store = new PairingStore({maxTokens:10});
  const pairs = Array.from({length:10}, (_, i) => {
    const deskId = 'fixture-desk-' + i;
    const deviceId = 'fixture-device-' + i;
    const pair = store.redeem({deviceId, ip:'fixture-ip-' + i, code:store.createCode(deskId).code});
    expect(pair.ok).toBe(true);
    if (!pair.ok) throw new Error('Fixture did not pair');
    return {deskId, deviceId, token:pair.token};
  });
  const spare = store.createCode('new-desk');
  expect(store.redeem({deviceId:'new-device',ip:'new-visitor',code:spare.code})).toMatchObject({
    ok:false, reason:'rate_limited',
  });
  for (const pair of pairs) expect(store.resolve(pair.deviceId, pair.token)?.deskId).toBe(pair.deskId);
});
