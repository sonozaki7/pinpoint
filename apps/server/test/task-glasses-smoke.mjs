// Run from an isolated copy via Node --import tsx. Only the local cloud socket
// is real; the T3 HTTP endpoint and thread-start executable are fixtures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { ApiFailure, HttpPinpointApi } from '../../glasses/src/api.ts';
import { DeskHub } from '../src/cloud/deskHub.ts';
import { attachDeskSocket } from '../src/cloud/deskSocketServer.ts';
import { loadSampleWorkspace } from '../src/cloud/sample.ts';
import { CloudService } from '../src/cloud/service.ts';
import { DeckStore } from '../src/core/decks.ts';
import { readEnv } from '../src/core/env.ts';
import { FakeTelegramNotifier } from '../src/core/fakes.ts';
import { ReviewStore } from '../src/core/reviews.ts';
import { PinpointService } from '../src/core/service.ts';
import { createNaiveSplitter } from '../src/core/splitter/index.ts';
import { createApp } from '../src/http/app.ts';
import { createCloudApp } from '../src/http/cloudApp.ts';
import { DeskClient } from '../src/relay/deskClient.ts';
import { createT3Client } from '../src/t3/index.ts';

const dir = await mkdtemp(join(tmpdir(),'pinpoint-task-fixtures-'));
const voice = { async transcribe() { throw new Error('No speech service in the task fixture'); } };
let cloud, httpServer, detach, desk, service;
try {
  const invokeLog = join(dir,'fixture-invocations');
  const cli = join(dir,'fake-t3.cjs');
  await writeFile(cli,`#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.deepEqual(args.slice(0,4), ['thread','start','fixture-project','-']);
assert.ok(args.includes('--json'));
const text = fs.readFileSync(0,'utf8');
fs.appendFileSync(${JSON.stringify(invokeLog)}, 'attempt\\n');
if (text === 'Review the uncertain fixture.') console.log('fixture lost its launch receipt');
else {
  assert.equal(text,'Review the confirmed fixture.');
  console.log(JSON.stringify({threadId:'fixture-thread',projectId:'fixture-project'}));
}
`,{mode:0o700});
  const makeDesk = () => {
    const env = readEnv({PINPOINT_MODE:'live',PINPOINT_DATA_DIR:join(dir,'desk'),T3_PROJECTS:'fixture-project'});
    const t3 = createT3Client({T3_TOKEN:'synthetic-fixture-only',T3_PROJECTS:'fixture-project',dataDir:env.dataDir}, {
      cliPath:cli,
      cliFallback:false,
      url:'http://fixture.invalid',
      fetchImpl:async (input,init) => {
        const url = new URL(String(input));
        assert.equal(url.hostname,'fixture.invalid');
        assert.equal(url.pathname,'/api/orchestration/shell');
        assert.ok(!init?.method || init.method === 'GET');
        return Response.json({
          projects:[{id:'fixture-project',title:'Fixture project'}],
          threads:[{id:'fixture-thread',projectId:'fixture-project',title:'Fixture thread',status:'running'}],
        });
      },
    });
    return new PinpointService({env,t3,t3Live:true,decks:new DeckStore(env.dataDir),reviews:new ReviewStore(env.dataDir),
      splitter:createNaiveSplitter(),voice,telegram:new FakeTelegramNotifier()});
  };
  service = makeDesk();
  let deskApp = createApp({service});
  const env = readEnv({PINPOINT_MODE:'cloud',PINPOINT_DATA_DIR:join(dir,'cloud')});
  cloud = new CloudService({env,voice,sample:loadSampleWorkspace(env),desk:new DeskHub({log:()=>undefined})});
  const cloudApp = createCloudApp({cloud,log:()=>undefined});
  httpServer = serve({fetch:cloudApp.fetch,hostname:'127.0.0.1',port:0});
  if (!httpServer.listening) await once(httpServer,'listening');
  detach = attachDeskSocket(httpServer,cloud.desk,{log:()=>undefined});
  const base = `http://127.0.0.1:${httpServer.address().port}`;
  const deviceId = randomUUID();
  desk = new DeskClient({cloudUrl:base,secret:randomUUID().replaceAll('-','').repeat(2),name:'Fixture desk',
    answer:async (request)=>deskApp.fetch(request),reconnect:false,log:()=>undefined});
  desk.start();
  const {code} = await desk.requestPairCode();
  let token = null;
  const glasses = new HttpPinpointApi(base,{device:async()=>deviceId,token:async()=>token});
  const paired = await glasses.pair(code);
  assert.equal(paired.ok,true);
  token = paired.token;
  assert.equal((await glasses.health()).workspace,'desk');

  const problem = (status,code,message) => (error) =>
    error instanceof ApiFailure && error.status===status && error.responseCode===code && error.responseError===message;
  const confirmed = 'Review the confirmed fixture.';
  await assert.rejects(glasses.task(confirmed),problem(409,'client_update_required','Update Pinpoint on your glasses'));
  await assert.rejects(glasses.task(confirmed,'invalid key'),problem(400,'bad_request','Invalid request key.'));
  const headers = new Headers({'X-Pinpoint-Device':deviceId,'X-Pinpoint-Token':token,'Content-Type':'application/json'});
  headers.append('Idempotency-Key','fixture-duplicate');
  headers.append('Idempotency-Key','fixture-duplicate');
  const duplicate = await fetch(base+'/api/task',{method:'POST',headers,body:JSON.stringify({text:confirmed})});
  assert.equal(duplicate.status,400);
  assert.equal((await duplicate.json()).code,'bad_request');
  await assert.rejects(readFile(invokeLog),{code:'ENOENT'});

  const key = 'Fixture:task._1';
  const result = await glasses.task(confirmed,key);
  assert.equal(result.ok,true);
  assert.equal(result.threadId,'fixture-thread');
  assert.deepEqual(await glasses.task(confirmed,key),result);
  await assert.rejects(glasses.task('A different fixture.',key),problem(409,'changed','Request key already used.'));
  assert.equal(await readFile(invokeLog,'utf8'),'attempt\n');

  const uncertain = 'Review the uncertain fixture.';
  const unknown = problem(502,'send_unconfirmed','Send unconfirmed. Check T3.');
  await assert.rejects(glasses.task(uncertain,'fixture-uncertain'),unknown);
  await assert.rejects(glasses.task(uncertain,'fixture-uncertain'),unknown);
  await service.stop();
  service = makeDesk();
  deskApp = createApp({service});
  await assert.rejects(glasses.task(uncertain,'fixture-uncertain-new-key'),unknown);
  assert.equal(await readFile(invokeLog,'utf8'),'attempt\nattempt\n');
  console.log('PASS: actual glasses client, paired cloud, desk service and T3 adapter; fake thread-start invoked exactly once per task.');
} finally {
  desk?.stop();
  cloud?.stop();
  detach?.();
  if (httpServer) {
    httpServer.closeAllConnections?.();
    await new Promise((resolve)=>httpServer.close(resolve));
  }
  await service?.stop();
  await rm(dir,{recursive:true,force:true});
}
