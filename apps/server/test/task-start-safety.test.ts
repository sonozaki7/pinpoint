import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createT3Client, type ShellThread } from '../src/t3/index.js';
import { MessageJournal } from '../src/t3/message-replay.js';
import { DeckStore } from '../src/core/decks.js';
import { readEnv } from '../src/core/env.js';
import { FakeTelegramNotifier } from '../src/core/fakes.js';
import { ReviewStore } from '../src/core/reviews.js';
import { PinpointService } from '../src/core/service.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import { createApp } from '../src/http/app.js';
import { stubVoice } from './helpers.js';

type TaskRequest = {text: string; title: string; requestKey?: string};
const temps: string[] = [];
afterEach(() => { for (const dir of temps.splice(0)) fs.rmSync(dir, {recursive:true, force:true}); });

function fixture(script: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-task-safety-'));
  temps.push(dir);
  const exe = path.join(dir, 'fake-t3');
  const attempts = path.join(dir, 'attempts.jsonl');
  fs.writeFileSync(exe, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = ${JSON.stringify(attempts)};
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const count = fs.readFileSync(log, 'utf8').trim().split('\\n').length;
process.stdin.resume();
${script}
`, {mode:0o700});
  const project = {id:'project-test',title:'pinpoint',
    defaultModelSelection:null as null | undefined | {instanceId:string;model:string}};
  const threads: ShellThread[] = [];
  const connect = () => {
    const client = createT3Client({
      dataDir:dir, T3_TOKEN:'fake-t3-token', T3_PROJECTS:'pinpoint',
    }, {
      cliPath:exe,
      fetchImpl: (async () => Response.json({projects:[project],threads})) as typeof fetch,
    });
    return {...client, startTask: (request: TaskRequest) => client.startTask!(request)};
  };
  return {dir,exe,project,threads,connect,attempts:(): string[][] => fs.existsSync(attempts)
    ? fs.readFileSync(attempts,'utf8').trim().split('\n').map((line)=>JSON.parse(line)) : []};
}
const input = {text:'Read the fixture and summarize it.',title:'Read the fixture',requestKey:'task-key-one'};

describe('durable new-task start', () => {
  it('does not run thread start again after a nonzero exit that might already have created a thread', async () => {
    const f = fixture(`
      if (count === 1) process.exit(1); // server may have created a thread before the client lost its answer
      console.log(JSON.stringify({threadId:'fake-duplicate-thread',provider:'codex'}));
    `);
    const result = await f.connect().startTask!(input);
    expect(result).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
    expect(await f.connect().startTask!(input)).toEqual(result);
    const another = {...input,requestKey:'new-key-different-device',title:'Other title'};
    expect(await f.connect().startTask!(another)).toEqual(result);
    expect(f.attempts()).toHaveLength(1);
  });

  it.each([
    ['unreadable output', "console.log('A warning mentions 8ad23231-b4a9-48d3-8377-a01a1508fb2c');"],
    ['wrong project', "console.log(JSON.stringify({threadId:'fixture-thread',projectId:'unexpected'}));"],
    ['killed process', "process.kill(process.pid, 'SIGTERM');"],
    ['no thread in the JSON', "console.log(JSON.stringify({projectId:'project-test',id:'project-test'}));"],
  ])('retains an unconfirmed reservation on %s', async (_name, script) => {
    const f = fixture(script);
    const result = await f.connect().startTask!(input);
    expect(result).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
    expect(await f.connect().startTask!({...input,requestKey:'fresh-retry-key'})).toEqual(result);
    expect(f.attempts()).toHaveLength(1);
  });

  it('chooses the fallback model before the one launch when the project explicitly lacks a default', async () => {
    const f = fixture("console.log(JSON.stringify({threadId:'fixture-thread',projectId:'project-test'}));");
    const result = await f.connect().startTask!(input);
    expect(result).toEqual({ok:true,threadId:'fixture-thread',title:input.title,agent:'Codex'});
    expect(f.attempts()).toEqual([[
      'thread','start','project-test','-','--title',input.title,'--json','--provider','codex','--model','gpt-6-luna',
    ]]);
  });

  it('keeps the project default and replays a confirmed launch after restart without storing the title or words', async () => {
    const f = fixture("console.log(JSON.stringify({threadId:'fixture-thread',projectId:'project-test'}));");
    f.project.defaultModelSelection = {instanceId:'claude',model:'fixture-default'};
    const result = await f.connect().startTask!(input);
    expect(result).toEqual({ok:true,threadId:'fixture-thread',title:input.title,agent:'Claude'});
    expect(f.attempts()).toEqual([['thread','start','project-test','-','--title',input.title,'--json']]);
    f.threads.push({
      id:'fixture-thread',title:'Fixture',projectId:'project-test',status:'idle',
      updatedAt:'2026-01-01T00:00:00Z',createdAt:'2026-01-01T00:00:00Z',
      archivedAt:null,deletedAt:null,settledAt:null,
    });
    expect(await f.connect().startTask!(input)).toEqual(result);
    expect(await f.connect().startTask!({...input,text:'Different instruction.'}))
      .toMatchObject({ok:false,code:'changed'});
    expect(f.attempts()).toHaveLength(1);
    const stored = fs.readFileSync(path.join(f.dir,'steer-replays','receipts.sqlite'),'utf8');
    expect(stored).not.toContain(input.text);
    expect(stored).not.toContain(input.title);
    expect(stored).not.toContain(input.requestKey);
  });

  it('does not guess a fallback when an older shell omits its default model', async () => {
    const f = fixture("process.stderr.write('No model configured'); process.exitCode=1;");
    f.project.defaultModelSelection = undefined;
    expect(await f.connect().startTask!(input)).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(f.attempts()).toEqual([['thread','start','project-test','-','--title',input.title,'--json']]);
  });

  it('allows a new action only after a proven no-spawn failure', async () => {
    const f = fixture("console.log(JSON.stringify({threadId:'fixture-thread',projectId:'project-test'}));");
    fs.renameSync(f.exe, f.exe + '.off');
    const failed = await f.connect().startTask!(input);
    expect(failed).toMatchObject({ok:false,code:'failed',error:'Could not launch the T3 CLI.'});
    fs.renameSync(f.exe + '.off', f.exe);
    expect(await f.connect().startTask!(input)).toEqual(failed);
    expect(f.attempts()).toHaveLength(0);
    expect(await f.connect().startTask!({...input,requestKey:'a-deliberate-new-action'})).toMatchObject({ok:true});
    expect(f.attempts()).toHaveLength(1);
  });

  it('commits before invoking the CLI, and deduplicates simultaneous requests and an independent second client', async () => {
    const f = fixture('setTimeout(() => process.exit(1), 600);');
    const t3 = f.connect();
    const first = t3.startTask!(input);
    const duplicate = t3.startTask!(input);
    await vi.waitFor(() => expect(f.attempts()).toHaveLength(1), {timeout:2500,interval:25});
    const {DatabaseSync} = await import('node:sqlite');
    const db = new DatabaseSync(path.join(f.dir,'steer-replays','receipts.sqlite'),{readOnly:true});
    try {
      const row = db.prepare('SELECT result FROM review_requests').get();
      expect(JSON.parse(String(row?.result))).toMatchObject({ok:false,code:'send_unconfirmed'});
    } finally { db.close(); }
    const other = await f.connect().startTask!({...input,requestKey:'second-device'});
    expect(other).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(await first).toEqual(other);
    expect(await duplicate).toEqual(other);
    expect(f.attempts()).toHaveLength(1);
  });


  it('keeps a timeout unconfirmed without launching again', async () => {
    const f = fixture(`
      process.on('SIGTERM', () => {
        fs.writeFileSync(log + '.stopped', '');
        process.exit(0);
      });
      setInterval(() => {}, 1000);
      fs.writeFileSync(log + '.ready', '');
    `);
    const realTimeout = globalThis.setTimeout;
    const marker = (suffix: string) => path.join(f.dir, 'attempts.jsonl' + suffix);
    async function waitForMarker(suffix: string) {
      const deadline = Date.now() + 2500;
      while (!fs.existsSync(marker(suffix)) && Date.now() < deadline) {
        await new Promise((resolve) => realTimeout(resolve, 15));
      }
      expect(fs.existsSync(marker(suffix))).toBe(true);
    }
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try {
      const pending = f.connect().startTask!(input);
      await waitForMarker('.ready');
      await vi.advanceTimersByTimeAsync(30_000);
      const result = await pending;
      expect(result).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check T3.'});
      await waitForMarker('.stopped');
      expect(await f.connect().startTask!({...input,requestKey:'post-timeout'})).toEqual(result);
      expect(f.attempts()).toHaveLength(1);
    } finally {
      if (!fs.existsSync(marker('.stopped'))) await vi.advanceTimersByTimeAsync(30_000);
      vi.useRealTimers();
    }
  });

  it('never starts a task on a retry after a simulated crash immediately after reservation', async () => {
    const f = fixture("console.log(JSON.stringify({threadId:'should-not-start'}));");
    const claim = MessageJournal.prototype.claimReview;
    const crash = vi.spyOn(MessageJournal.prototype,'claimReview').mockImplementationOnce(function (
      this: MessageJournal, ...args: Parameters<typeof claim>
    ) {
      claim.apply(this,args);
      throw new Error('Simulated process loss after reservation commit');
    });
    try { await f.connect().startTask!(input); }
    finally { crash.mockRestore(); }
    expect(await f.connect().startTask!(input)).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(await f.connect().startTask!({...input,requestKey:'new-key'})).toMatchObject({ok:false,code:'send_unconfirmed'});
    expect(f.attempts()).toHaveLength(0);
  });

  it('fails closed at the live HTTP and T3 boundaries without a key, and forwards a supplied service key', async () => {
    const f = fixture("console.log(JSON.stringify({threadId:'fixture-thread',projectId:'project-test'}));");
    const t3 = f.connect();
    const service = new PinpointService({
      env:readEnv({PINPOINT_MODE:'live',PINPOINT_DATA_DIR:f.dir,SPLITTER_PROVIDER:'fixture'}),
      t3,t3Live:true,telegram:new FakeTelegramNotifier(),voice:stubVoice,splitter:createNaiveSplitter(),
      decks:new DeckStore(f.dir),reviews:new ReviewStore(f.dir),
    });
    const app = createApp({service});
    const response = await app.request('/api/task',{method:'POST',body:JSON.stringify({text:input.text})});
    expect(await response.json()).toMatchObject({ok:false,code:'client_update_required'});
    expect(await t3.startTask!({text:input.text,title:input.title})).toMatchObject({ok:false,code:'client_update_required'});
    expect(f.attempts()).toHaveLength(0);
    expect(await service.task(input.text,input.requestKey)).toMatchObject({ok:true,threadId:'fixture-thread'});
    expect(f.attempts()).toHaveLength(1);
  });
});
