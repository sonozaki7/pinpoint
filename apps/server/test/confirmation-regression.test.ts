import { expect, it } from 'vitest';
import type { Deck, ReviewDraft } from '../../../shared/contract.js';
import type { PinpointService } from '../src/core/service.js';
import { GmailDraftSource } from '../src/sources/gmail.js';
import { buildDeck } from '../src/core/decks.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import type { AttentionThread } from '../src/core/types.js';
import { createApp } from '../src/http/app.js';

const id = 'gmail:fixture';
const deck = { threadId: id, sourceMessageId: 'version-b', sourceVersion: 'display-b' } as Deck;
const saved = { threadId: id, sourceMessageId: deck.sourceMessageId, sourceVersion: deck.sourceVersion,
  seen: [], notes: [], updatedAt: '2026-11-01T00:00:00.000Z' } as ReviewDraft;

it('does not dispatch an old Gmail confirmation after a newer deck loads on the same device', async () => {
  let writes = 0;
  const fixture = {
    id: 'fixture', messageId: 'wire-b', threadId:'thread', to:'', toName:'Fixture',
    subject:'Sample draft', body:'This is the later version of the sample message.',
    updatedAt: '2026-11-01T00:00:00.000Z', link:'',
  };
  const gmail = new GmailDraftSource({ drafts: {
    listDrafts: async () => [fixture],
    getDraft: async () => fixture,
    getReviewedDraft: async () => ({draft:fixture, version:'wire-b', raw:'fixture', recipient:'you'}),
    sendDraft: async () => { throw new Error('Legacy send called'); },
    updateDraft: async () => { throw new Error('Legacy update called'); },
    sendReviewedDraft: async () => { writes++; return {id:'sent',threadId:'thread',link:''}; },
  } });
  const thread: AttentionThread = {
    threadId:id, title:'Synthetic draft', app:'gmail', project:'Gmail', attention:'report',
    updatedAt:fixture.updatedAt,
  };
  const { source } = await gmail.getSource(id);
  const later = await buildDeck(createNaiveSplitter(), thread, source);
  const noNotes = {...saved, sourceMessageId: later.sourceMessageId, sourceVersion: later.sourceVersion};
  const service = {
    env: { mode: 'live', dataDir: '/unused', allowedOrigins: [] },
    inbox: { sourceFor: () => gmail },
    getDeckHttp: async () => ({ status: 'ready', deck:later }),
    getDraft: async () => noNotes,
    send: async () => {
      try {
        await gmail.deliver({thread, deck:later, draft:noNotes, source, message:''});
        return {ok:true, delivered:'gmail'};
      } catch (error) { return {ok:false,delivered:'gmail',error:(error as Error).message}; }
    },
  } as unknown as PinpointService;
  const app = createApp({ service });
  expect(await (await app.request('/api/deck/' + id)).json()).toMatchObject({recipient:'you'});
  const result = await app.request('/api/review/' + id + '/send', {
    method: 'POST', headers:{'idempotency-key':'fixture-a'}, body: JSON.stringify({ sourceVersion: 'display-a',revision:'reviewed-a' }),
  });
  expect(await result.json()).toMatchObject({ ok: false, code: 'changed' });
  expect(writes).toBe(0);
});

it('passes an opaque Gmail revision unchanged to the authoritative send check', async () => {
  let received: unknown;
  const service = {
    env:{mode:'live',dataDir:'/unused',allowedOrigins:[]},
    send:async (_id:string,options:unknown)=>{received=options;return {ok:true,delivered:'gmail'};},
  } as unknown as PinpointService;
  const app=createApp({service});
  const send=(body:unknown)=>app.request('/api/review/'+id+'/send',{
    method:'POST',headers:{'idempotency-key':'fixture-gmail-send'},body:JSON.stringify(body),
  });
  for (const body of [{},{sourceVersion:'display-b'}]) {
    const response=await send(body);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({code:'client_update_required',error:'Update Pinpoint on your glasses'});
  }
  expect(received).toBeUndefined();
  expect(await (await send({sourceVersion:'display-b',revision:'opaque:Exact'})).json()).toMatchObject({ok:true});
  expect(received).toMatchObject({requestKey:'fixture-gmail-send',sourceVersion:'display-b',revision:'opaque:Exact'});
});

it('does not let a save change the confirmed review while Gmail send is in progress', async () => {
  let entered!: () => void;
  let complete!: () => void;
  const enteredSend = new Promise<void>((resolve) => { entered = resolve; });
  const activeSend = new Promise<void>((resolve) => { complete = resolve; });
  let saves = 0;
  const service = {
    env: { mode:'live', dataDir:'/unused', allowedOrigins:[] },
    getDraft: async () => saved,
    putDraft: async () => { saves++; return saved; },
    send: async () => { entered(); await activeSend; return { ok: true, delivered:'gmail' }; },
  } as unknown as PinpointService;
  const app = createApp({service});
  const route = '/api/review/' + id;
  const sent = app.request(route + '/send', { method:'POST', headers:{'idempotency-key':'fixture-race'}, body:JSON.stringify({ sourceVersion:'display-b',revision:'fixture-reviewed' }) });
  try {
    await enteredSend;
    expect((await app.request(route, { method:'PUT', body:'{"notes":[]}' })).status).toBe(409);
    expect(saves).toBe(0);
  } finally {
    complete();
    await sent;
  }
});


it('requires a client-provided review send key on the live desk', async () => {
  let dispatched = 0;
  const service = {
    env:{mode:'live',allowedOrigins:[]},
    send:async()=>{dispatched++;return {ok:true,delivered:'t3'};},
  } as unknown as PinpointService;
  const response = await createApp({service}).request('/api/review/fixture/send',{method:'POST'});
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({code:'client_update_required',error:'Update Pinpoint on your glasses'});
  expect(dispatched).toBe(0);
});

it('passes the exact duplicate-protection key and preserves a typed unconfirmed result', async () => {
  const unknown = {ok:false,delivered:'t3',code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'};
  let value: unknown;
  const service = {
    env:{mode:'live',allowedOrigins:[]},
    send:async (_id: string, options:unknown)=>{value=options;return unknown;},
  } as unknown as PinpointService;
  const response = await createApp({service}).request('/api/review/fixture/send',{
    method:'POST',headers:{'Idempotency-Key':'Case._:key'},body:JSON.stringify({sourceVersion:'version',revision:'fixture-revision'}),
  });
  expect(value).toMatchObject({requestKey:'Case._:key',sourceVersion:'version'});
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual(unknown);
});

it('requires exactly one live task key and hands it to the real service boundary unchanged', async () => {
  const calls: unknown[][] = [];
  const unconfirmed = {ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'};
  const service = {
    env:{mode:'live',allowedOrigins:[]},
    task:async (...args:unknown[]) => {calls.push(args);return unconfirmed;},
  } as unknown as PinpointService;
  const app=createApp({service});
  const send=(headers?:HeadersInit)=>app.request('/api/task',{
    method:'POST',headers,body:JSON.stringify({text:'Review this fixture.'}),
  });
  const missing=await send();
  expect(missing.status).toBe(409);
  expect(await missing.json()).toEqual({ok:false,code:'client_update_required',error:'Update Pinpoint on your glasses'});
  for (const headers of [
    [['Idempotency-Key','same'],['Idempotency-Key','same']],
    {'Idempotency-Key':'no spaces allowed'},
    {'Idempotency-Key':'x'.repeat(129)},
  ] satisfies HeadersInit[]) {
    const invalid=await send(headers);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({code:'bad_request',error:'Invalid request key.'});
  }
  expect(calls).toEqual([]);
  const status=await send({'Idempotency-Key':'Case._:Stable-1'});
  expect(status.status).toBe(502);
  expect(await status.json()).toEqual(unconfirmed);
  expect(calls).toEqual([['Review this fixture.','Case._:Stable-1']]);
});

it('passes through the core Gmail revision exactly on save, read and edit', async () => {
  const proof = {...saved,revision:'authoritative-from-core'};
  const service = {
    env:{mode:'live',allowedOrigins:[],dataDir:'/unused'},
    putDraft:async()=>proof,
    getDraft:async()=>proof,
    edit:async()=>({ok:true,pointId:'p1',before:'Fixture.',after:'Later.',revision:proof.revision}),
  } as unknown as PinpointService;
  const app=createApp({service});
  for (const request of [
    () => app.request('/api/review/'+id,{method:'PUT',body:JSON.stringify({sourceVersion:'display-b',notes:[]})}),
    () => app.request('/api/review/'+id),
    () => app.request('/api/edit/'+id,{method:'POST',body:JSON.stringify({pointId:'p1',text:'Later.',sourceVersion:'display-b'})}),
  ]) {
    const result=await request();
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({revision:proof.revision});
  }
});
