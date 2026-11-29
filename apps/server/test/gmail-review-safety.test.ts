import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import { GmailConnector } from '../src/connectors/gmail.js';
import { GmailDraftSource, withGmailReview } from '../src/sources/gmail.js';
import { buildDeck } from '../src/core/decks.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import type { AttentionThread } from '../src/core/types.js';

const thread: AttentionThread = {
  threadId: 'gmail:fixture', title: 'Synthetic draft', app: 'gmail',
  project: 'Gmail', attention: 'report', updatedAt: '2026-01-01T00:00:00.000Z',
};
const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pinpoint-gmail-review-'));
  directories.push(dir);
  const body = 'Here is the first sentence. Here is the second sentence.\r\n';
  const headers = [
    ['To', 'Fixture <fixture@recipient.invalid>'],
    ['From', 'Sender <sender@recipient.invalid>'],
    ['Reply-To', 'sender@recipient.invalid'],
    ['Subject', 'Re: Synthetic draft'],
    ['In-Reply-To', '<previous@recipient.invalid>'],
    ['References', '<previous@recipient.invalid>'],
    ['MIME-Version', '1.0'],
    ['Content-Type', 'text/plain; charset=UTF-8'],
    ['Content-Transfer-Encoding', '8bit'],
  ];
  const state = {
    messageId: 'm1', threadId: 't1', body, headers,
    account: 'sender@recipient.invalid',
    set(name: string, value: string) {
      const old = this.headers.find(([field]) => field === name);
      if (old) old[1] = value;
      else this.headers.push([name, value]);
    },
    send: async (_message: unknown): Promise<Response> => Response.json({ id: 'sent', threadId: 't1' }),
  };
  const writes: { method: string; body: unknown }[] = [];
  const raw = () => state.headers.map(([name, value]) => `${name}: ${value}`).join('\r\n') +
    '\r\n\r\n' + state.body;
  const makeConnector = () => new GmailConnector({
    auth: { accessToken: async () => 'synthetic' },
    fetchImpl: async (input, init) => {
      const endpoint = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = init?.method ?? 'GET';
      if (endpoint.pathname.endsWith('/profile')) return Response.json({ emailAddress: state.account });
      if (method !== 'GET') {
        const submitted = JSON.parse(String(init?.body));
        writes.push({ method, body: submitted });
        return endpoint.pathname.endsWith('/send') ? state.send(submitted) : Response.json({ id: 'fixture' });
      }
      return Response.json({ id: 'fixture', message: {
        id: state.messageId, threadId: state.threadId,
        raw: Buffer.from(raw()).toString('base64url'),
        payload: { mimeType: 'text/plain', headers: state.headers.map(([name, value]) => ({ name, value })),
          body: { data: Buffer.from(state.body).toString('base64url') } },
      } });
    },
  });
  async function review(edited = true) {
    const source = new GmailDraftSource({ drafts: makeConnector(), ...{ dataDir: dir } });
    const detail = await source.getSource(thread.threadId);
    const deck = await buildDeck(createNaiveSplitter(), thread, detail.source);
    const point = deck.points[1]!;
    const draft = {
      threadId: thread.threadId, sourceMessageId: deck.sourceMessageId, seen: [],
      notes: edited ? [{ pointId: point.id, verdict: 'note' as const, after: 'Same sentence, edited.' }] : [],
      updatedAt: deck.createdAt,
      revision: edited ? 'test-revision' : 'empty-review-revision',
    };
    const dispatch = () => source.deliver({ source: detail.source, deck, draft, thread, message: '' });
    const deliver = () => withGmailReview({ sourceVersion: deck.sourceVersion, revision: edited ? 'test-revision' : undefined },
      dir, dispatch, { currentRevision: () => 'test-revision' });
    return { source, deck, draft, dispatch, deliver };
  }
  return { dir, state, review, writes, raw, body };
}

it('does not send when reviewed recipients change but the body stays the same', async () => {
  const { review, state, writes } = await fixture();
  const { deliver } = await review();
  state.headers[0]![1] = 'Updated <updated@recipient.invalid>';
  await expect(deliver()).rejects.toThrow('Draft changed. Review it again.');
  expect(writes).toHaveLength(0);
});

it('refuses to rebuild non-plain mail', async () => {
  const { review, state, writes } = await fixture();
  state.set('Content-Type', 'text/html; charset=UTF-8');
  const { deliver } = await review();
  await expect(deliver()).rejects.toThrow('Open this draft in Gmail.');
  expect(writes).toHaveLength(0);
});

it.each(['messageId', 'threadId', 'body'] as const)('never sends a changed %s', async (field) => {
  const { review, state, writes } = await fixture();
  const { deliver } = await review();
  state[field] += '-different';
  await expect(deliver()).rejects.toThrow('Draft changed. Review it again.');
  expect(writes.length).toBe(0);
});

it.each(['Cc', 'Bcc', 'From', 'Subject', 'Reply-To', 'References', 'In-Reply-To'])(
  'never sends a changed %s header', async (name) => {
    const { review, state, writes } = await fixture();
    const { deliver } = await review();
    state.set(name, (state.headers.find(([key]) => key === name)?.[1] ?? '') + ' Changed');
    await expect(deliver()).rejects.toThrow('Draft changed. Review it again.');
    expect(writes.length).toBe(0);
  },
);

it.each([
  ['Content-Type', 'multipart/mixed; boundary=fixture'],
  ['Content-Type', 'multipart/alternative; boundary=fixture'],
  ['Content-Disposition', 'attachment; filename=fixture.txt'],
  ['Content-Disposition', 'inline; filename=fixture.txt'],
  ['Content-Id', '<inline-fixture>'],
  ['Content-Transfer-Encoding', 'binary'],
])('routes unsupported %s mail back to Gmail for both edits and sends', async (name, value) => {
  const { state, review, writes } = await fixture();
  state.headers = state.headers.filter(([field]) => field !== name);
  state.headers.push([name, value]);
  const { source, deck, deliver } = await review();
  const point = deck.points[0]!;
  const edit = await source.edit({ thread, point, before: point.quote, text: 'Say This changed.' });
  expect(edit).toMatchObject({ ok: false, error: 'Open this draft in Gmail.' });
  await expect(deliver()).rejects.toThrow('Open this draft in Gmail.');
  expect(writes.length).toBe(0);
});

it('posts one exact reviewed message even if the stored draft changes after the final read', async () => {
  const { review, state, writes, raw, body } = await fixture();
  const originalHeaders = raw().split('\r\n\r\n')[0];
  const { deliver } = await review();
  state.send = async (request) => {
    // Model Gmail changing the stored version after its final read. The send
    // uses the explicitly supplied message body, not the stored draft.
    state.body = 'Unexpected later edit.';
    state.headers[0]![1] = 'not the reviewed recipient';
    const submitted = request as { id: string; message: { raw: string; threadId: string } };
    const expected = originalHeaders + '\r\n\r\n' +
      body.replace('Here is the second sentence.', 'Same sentence, edited.');
    expect(submitted.id).toBe('fixture');
    expect(submitted.message.threadId).toBe('t1');
    expect(Buffer.from(submitted.message.raw, 'base64url').equals(Buffer.from(expected))).toBe(true);
    return Response.json({ id: 'accepted', threadId: 't1' });
  };
  await expect(deliver()).resolves.toMatchObject({ delivered: 'gmail' });
  expect(writes.map(({ method }) => method)).toEqual(['POST']);
  await expect(deliver()).rejects.toThrow('Draft already sent.');
  expect(writes.length).toBe(1);
});

it('reports uncertain delivery and blocks concurrent calls and a restart without replaying Gmail', async () => {
  const { review, state, writes } = await fixture();
  const { deliver } = await review();
  state.send = async () => { throw new DOMException('Network response lost', 'TimeoutError'); };
  const outcomes = await Promise.allSettled([deliver(), deliver()]);
  expect(outcomes.every((outcome) => outcome.status === 'rejected' &&
    outcome.reason.message === 'Send unconfirmed. Check Gmail.')).toBe(true);
  const restarted = await review();
  await expect(restarted.deliver()).rejects.toThrow('Send unconfirmed. Check Gmail.');
  expect(writes.length).toBe(1);
  const dir = path.join(directories.at(-1)!, 'gmail-send-receipts');
  const [file] = await fs.readdir(dir);
  expect(file).toMatch(/^[a-f0-9]{64}$/);
  expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
  expect((await fs.stat(path.join(dir, file!))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(path.join(dir, file!))).size).toBe(0);
});

it.each(['8bit', 'quoted-printable', 'base64'])(
  'keeps the original charset, transfer encoding and untouched characters (%s)',
  async (encoding) => {
    const { review, state, raw, writes } = await fixture();
    const text = 'Here is café 東京 🙂.  Here is the second sentence.\r\n\r\n';
    state.set('Content-Transfer-Encoding', encoding);
    state.body = encoding === 'base64' ? Buffer.from(text).toString('base64') :
      encoding === 'quoted-printable' ? 'Here is caf=C3=A9 =E6=9D=B1=E4=BA=AC =F0=9F=99=82.  ' +
        '\r\n'.replace('\r\n', '=\r\n') + 'Here is the second sentence.\r\n\r\n' : text;
    const head = raw().split('\r\n\r\n')[0]!;
    const { deliver } = await review();
    await deliver();
    const wire = Buffer.from((writes[0]!.body as { message: { raw: string } }).message.raw, 'base64url').toString();
    expect(wire.startsWith(head + '\r\n\r\n')).toBe(true);
    const data = wire.slice(head.length + 4);
    const decoded = encoding === 'base64' ? Buffer.from(data, 'base64').toString() :
      encoding === 'quoted-printable' ? Buffer.from(data.replace(/=\r\n/g, '')
        .replace(/=([A-F0-9]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString()
        : data;
    expect(decoded).toBe(text.replace('Here is the second sentence.', 'Same sentence, edited.'));
  },
);


it('refuses a draft with a hidden extra recipient before any send', async () => {
  const { review, state, writes } = await fixture();
  state.set('Cc', 'one' + String.fromCharCode(64) + 'recipient.invalid');
  const { deliver } = await review();
  await expect(deliver()).rejects.toThrow('Open this draft in Gmail.');
  expect(writes.length).toBe(0);
});


it.each([
  ['To', 'first@example.invalid, second@example.invalid'],
  ['To', 'Team: first@example.invalid;'],
  ['To', 'first%40other@example.invalid'],
  ['To', '=?UTF-8?B?Wg==?= <first@example.invalid>'],
  ['To', '"another@example.invalid" <first@example.invalid>'],
  ['Bcc', 'extra@example.invalid'],
  ['Cc', ''],
  ['Reply-To', 'extra@example.invalid'],
  ['Sender', 'extra@example.invalid'],
])('rejects ambiguous or hidden addressing in %s for edit and send', async (header, value) => {
  const { review, state, writes } = await fixture();
  state.set(header, value);
  const { source, deck, deliver } = await review();
  expect(source.recipientFor(deck.sourceMessageId)).toBeUndefined();
  const point = deck.points[0]!;
  expect(await source.edit({ thread, point, before: point.quote, text: 'Say This changed.' })).toMatchObject({ ok:false, error:'Open this draft in Gmail.' });
  await expect(deliver()).rejects.toThrow('Open this draft in Gmail.');
  expect(writes.length).toBe(0);
});

it('labels the exact main recipient as you, and shows aliases and other addresses literally', async () => {
  const { review, state } = await fixture();
  state.set('To', 'Fixture <' + state.account + '>');
  const self = await review(false);
  expect(self.source.recipientFor(self.deck.sourceMessageId)).toBe('you');
  const alias = state.account.replace('@', '+demo@');
  state.set('To', alias);
  const addressed = await review(false);
  expect(addressed.source.recipientFor(addressed.deck.sourceMessageId) === alias).toBe(true);
});

it('never sends without the explicit confirmation context', async () => {
  const { review, writes } = await fixture();
  const { dispatch } = await review(false);
  await expect(dispatch()).rejects.toThrow('Open this draft in Gmail.');
  expect(writes.length).toBe(0);
});
