import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {HttpError} from '../src/core/errors.js';
import {handleCallbackQuery,mailOfferRef,type CallbackDeps} from '../src/telegram/callbacks.js';
import {createTelegramNotifier} from '../src/telegram/index.js';
import {JsonStateStore} from '../src/telegram/store.js';
import {TelegramTransport} from '../src/telegram/transport.js';
import type {Deck} from '../../../shared/contract.js';

const dirs:string[]=[];
afterEach(async()=>{await Promise.all(dirs.splice(0).map(dir=>rm(dir,{recursive:true,force:true})));});
async function temp(){const dir=await mkdtemp(join(tmpdir(),'pinpoint-telegram-mail-'));dirs.push(dir);return dir;}
interface Call {method:string;params:Record<string,any>}
async function fixture(){
  const dir=await temp(),store=new JsonStateStore(join(dir,'telegram.json'));
  await store.update(state=>{state.topics['gmail:draft-1']={threadId:'gmail:draft-1',chatId:'-1005550001111',topicId:42,
    title:'Pilot handover',attention:'report',app:'gmail',status:'needs',pointCount:1,headerMessageId:56,
    targetLink:'https://mail.google.com/mail/u/0/#drafts/fixture',sourceMessageId:'mail-source',sourceVersion:'mail-display',
    sourceMessageIds:[],parts:[],updatedAt:'2026-11-27T10:00:00.000Z'};});
  const calls:Call[]=[],reads:unknown[][]=[],sends:unknown[][]=[];
  const transport=new TelegramTransport({token:'fixture-only',dryRun:false,logPath:join(dir,'unused'),allocateId:async()=>1,
    minIntervalMs:0,sleep:async()=>undefined,fetchImpl:async(url,init)=>{
      const method=String(url).split('/').pop()!,params=JSON.parse(String(init?.body));calls.push({method,params});
      return Response.json({ok:true,result:method==='sendMessage'?{message_id:901}:true});
    }});
  let now=Date.parse('2026-11-27T10:00:00.000Z');
  const preview={revision:'captured-empty-review',recipient:'priya@recipient.invalid',subject:'Pilot handover',body:'Exact original draft.\nSecond line.'};
  const deps:CallbackDeps={chatId:'-1005550001111',transport,store,allowedUserIds:new Set(['10','12']),
    onAgreeAll:async()=>undefined,onCheckMail:async(...args)=>{reads.push(args);return {...preview};},
    onSend:async(...args)=>{sends.push(args);},setTopicStatus:async()=>undefined,nowIso:()=>new Date(now).toISOString()};
  const offer={id:'offer',userId:'10',message:{chatId:deps.chatId,id:56},
    data:'mail:'+mailOfferRef('gmail:draft-1','mail-source','mail-display')};
  async function open(){await handleCallbackQuery(deps,offer);return (await store.get()).topics['gmail:draft-1']!.mailConfirmation!;}
  const finish=(ref:string,patch:Record<string,unknown>={})=>({id:'send-confirmed',userId:'10',
    message:{chatId:deps.chatId,id:901},data:'mailsend:'+ref,...patch});
  return {dir,store,calls,reads,sends,preview,deps,offer,open,finish,advance:(ms:number)=>{now+=ms;}};
}

describe('versioned Gmail phone confirmation',()=>{
  it('offers Send as written only with the allowlist and both versioned hooks',async()=>{
    const dir=await temp();
    const source={sourceMessageId:'mail-source',text:'Exact original draft.',app:'gmail' as const,
      target:{recipient:'priya@recipient.invalid',subject:'Pilot handover',link:'https://mail.google.com/mail/u/0/#drafts/fixture'}};
    const thread={threadId:'gmail:draft-1',title:'Pilot handover',attention:'report' as const,app:'gmail' as const};
    const deck:Deck={threadId:thread.threadId,sourceMessageId:source.sourceMessageId,sourceVersion:'mail-display',title:thread.title,
      attention:'report',headline:'Draft',createdAt:'2026-11-27T10:00:00.000Z',splitter:'fixture',
      points:[{id:'p1',index:1,kind:'draft',glance:'Original draft',quote:source.text}]};
    const notifier=createTelegramNotifier({PINPOINT_TELEGRAM_USER_IDS:'10'},{dataDir:dir,onAgreeAll:async()=>undefined,
      onCheckMail:async()=>({revision:'reviewed',recipient:source.target.recipient,subject:source.target.subject,body:source.text}),
      onSend:async()=>undefined,sleep:async()=>undefined});
    await notifier.onAttention(thread,source,deck);
    const output=(await readFile(join(dir,'telegram-dryrun.log'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const keyboard=output.filter(entry=>entry.method==='editMessageReplyMarkup').at(-1)?.params.reply_markup.inline_keyboard;
    expect(keyboard).toEqual([[{text:'📄 Read draft',url:source.target.link},
      {text:'✉️ Send as written',callback_data:'mail:'+mailOfferRef(thread.threadId,source.sourceMessageId,deck.sourceVersion!)}]]);
  });

  it('shows the complete recipient, subject and body then sends only the captured version/revision once',async()=>{
    const f=await fixture(),pending=await f.open();
    expect(f.reads).toEqual([['gmail:draft-1','mail-source','mail-display']]);expect(f.sends).toEqual([]);
    const confirmation=f.calls.find(call=>call.method==='sendMessage')!;
    expect(confirmation.params.text).toContain(f.preview.recipient);
    expect(confirmation.params.text).toContain('Subject: '+f.preview.subject+'\n\n'+f.preview.body);
    expect(confirmation.params.parse_mode).toBeUndefined();
    expect(pending).toMatchObject({status:'ready',messageId:901,userId:'10',revision:'captured-empty-review'});
    await handleCallbackQuery(f.deps,f.finish(pending.ref));
    await handleCallbackQuery({...f.deps,store:new JsonStateStore(join(f.dir,'telegram.json'))},f.finish(pending.ref,{id:'later'}));
    expect(f.sends).toEqual([['gmail:draft-1','mail-source','mail-display','tg:send-confirmed','captured-empty-review']]);
    expect((await f.store.get()).topics['gmail:draft-1']).toMatchObject({mailSendClosed:true,mailConfirmation:{status:'finished',outcome:'Sent'}});
  });

  it.each([
    ['another allowed user',{userId:'12'}],['unlisted user',{userId:'11'}],
    ['wrong chat',{message:{chatId:'other-group',id:901}}],['wrong message',{message:{chatId:'-1005550001111',id:56}}],
  ])('does not send from %s',async(_name,patch)=>{
    const f=await fixture(),pending=await f.open();await handleCallbackQuery(f.deps,f.finish(pending.ref,patch));
    expect(f.sends).toEqual([]);expect((await f.store.get()).topics['gmail:draft-1']!.mailConfirmation?.status).toBe('ready');
  });

  it.each(['sourceMessageId','sourceVersion'] as const)('rejects a changed card %s after confirmation',async(field)=>{
    const f=await fixture(),pending=await f.open();
    await f.store.update(state=>{state.topics['gmail:draft-1']![field]='changed';});
    await handleCallbackQuery(f.deps,f.finish(pending.ref));expect(f.sends).toEqual([]);
    expect(f.calls.at(-1)?.params.text).toBe('Draft changed. Review it again.');
  });

  it('expires confirmation and never truncates long bodies into a sendable preview',async()=>{
    const f=await fixture(),pending=await f.open();f.advance(15*60_000);
    await handleCallbackQuery(f.deps,f.finish(pending.ref));expect(f.sends).toEqual([]);
    expect(f.calls.at(-1)?.params.text).toBe('Draft changed. Review it again.');
    f.preview.revision='new-review';f.preview.body='x'.repeat(4096);await handleCallbackQuery(f.deps,f.offer);
    expect(f.calls.filter(call=>call.method==='sendMessage')).toHaveLength(1);
    expect(f.calls.at(-1)?.params.text).toBe('Open this draft in Gmail.');
  });

  it('cancels without sending and cannot reuse the cancelled confirmation',async()=>{
    const f=await fixture(),pending=await f.open();
    await handleCallbackQuery(f.deps,f.finish(pending.ref,{data:'mailcancel:'+pending.ref}));
    await handleCallbackQuery(f.deps,f.finish(pending.ref));expect(f.sends).toEqual([]);
    expect((await f.store.get()).topics['gmail:draft-1']!.mailConfirmation).toMatchObject({status:'finished',outcome:'Cancelled — nothing sent.'});
  });

  it('never swaps a newer saved review into the older confirmation',async()=>{
    const f=await fixture(),pending=await f.open();f.preview.revision='newer-review';
    f.deps.onSend=async(...args)=>{f.sends.push(args);if(args[4]!==f.preview.revision)throw new HttpError(409,'Draft changed. Review it again.','changed');};
    await handleCallbackQuery(f.deps,f.finish(pending.ref));expect(f.sends[0]?.[4]).toBe('captured-empty-review');
    expect((await f.store.get()).topics['gmail:draft-1']!.mailConfirmation?.outcome).toBe('Draft changed. Review it again.');
    const next=await f.open();expect(next.ref).not.toBe(pending.ref);expect(next.revision).toBe('newer-review');
  });

  it('keeps an uncertain send closed across callbacks and restart',async()=>{
    const f=await fixture(),pending=await f.open();
    f.deps.onSend=async(...args)=>{f.sends.push(args);throw new HttpError(502,'Send unconfirmed. Check Gmail.','gmail_send_unconfirmed');};
    await handleCallbackQuery(f.deps,f.finish(pending.ref));const restarted={...f.deps,store:new JsonStateStore(join(f.dir,'telegram.json'))};
    await handleCallbackQuery(restarted,f.finish(pending.ref,{id:'retry'}));await handleCallbackQuery(restarted,f.offer);
    expect(f.sends).toHaveLength(1);
    expect((await restarted.store.get()).topics['gmail:draft-1']).toMatchObject({mailSendClosed:true,mailConfirmation:{status:'finished',outcome:'Send unconfirmed. Check Gmail.'}});
    expect(f.calls.at(-1)?.params.text).toBe('Send unconfirmed. Check Gmail.');
  });

  it('reserves in-flight confirmation before dispatch so concurrent callbacks cannot send twice',async()=>{
    const f=await fixture(),pending=await f.open();let finish!:()=>void;
    const sending=new Promise<void>(resolve=>{finish=resolve;});f.deps.onSend=async(...args)=>{f.sends.push(args);await sending;};
    const first=handleCallbackQuery(f.deps,f.finish(pending.ref));
    for(let i=0;i<25&&!f.sends.length;i++)await new Promise(resolve=>setTimeout(resolve,1));expect(f.sends).toHaveLength(1);
    await handleCallbackQuery(f.deps,f.finish(pending.ref,{id:'duplicate'}));expect(f.sends).toHaveLength(1);finish();await first;
  });
});
