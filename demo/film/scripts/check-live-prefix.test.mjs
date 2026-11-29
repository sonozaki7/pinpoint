import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {reviewedProductionPrefix} from '../src/pinpoint-live/prefix.ts';
import {adaptRecorderV1} from '../src/pinpoint-live/timeline.ts';
import {checkPrefixWindow} from '../src/pinpoint-live/edit.ts';

const hash=s=>createHash('sha256').update(s).digest('hex');
const start=1700000000000,commit='a'.repeat(40),thread='thread:prefix-case';
const threadRef=hash(thread).slice(0,16),run='0123456789abcdef',message='abcdef0123456789';
function scenario(change={}){
  const raw={version:1,clock:'unix_ms (Mac) + monotonic elapsed_ms',result:'failed',chapter:'t3',
    productionEligible:true,environment:'live production',threadId:thread,startedAtUnixMs:start,
    frames:Array.from({length:12},(_,i)=>({elapsed_ms:(i+1)*1000,file:`frames/${String(i+1).padStart(6,'0')}.png`})),
    events:[
      {elapsed_ms:10,type:'result',label:'Desk listener verified locally with lsof',deskCommit:commit,binding:'127.0.0.1 only (lsof)'},
      {elapsed_ms:1000,type:'input',gesture:'tap',label:'Record change'},
      {elapsed_ms:2500,type:'input',gesture:'voice',label:'Speak change',clip:'voice/change.wav',
        spokenWords:'Check the finished app file too.',audioRoute:'test-microphone'},
      {elapsed_ms:4000,type:'result',label:'Speak change',transcript:'Check the finished app file too.',
        server:{mode:'transcribed',engine:'T3',audioUploadStatus:200},
        sdk:{audioFrames:8,speechFrames:5,stoppedAfterSilence:true,scopeVerified:true,testMicrophone:true}},
      {elapsed_ms:5000,type:'input',gesture:'double-tap',label:'Resume'},
      {elapsed_ms:7000,type:'input',gesture:'tap',label:'Send change'},
      {elapsed_ms:9500,type:'result',mode:'active',server:{mode:'started'},resultId:message,runId:run,threadId:threadRef,text:'Change received.'},
      {elapsed_ms:10000,type:'step',step:'send-change',state:'confirmed'},
      {elapsed_ms:10001,type:'step',step:'read-revision',state:'start'},
      {elapsed_ms:12500,type:'stopped',reason:'no exact privacy-safe excerpt matched the read-back requirement'},
      {elapsed_ms:12500,type:'step',step:'read-revision',state:'stopped'},
    ]};
  const assets={readerBuild:true,source:'https://pinpoint.qolso.com/app/',operatorScriptSha256:'b'.repeat(64),originalHtmlSha256:'c'.repeat(64),
    assets:[{path:'/app/assets/app.js',sha256:'d'.repeat(64)},{path:'/app/assets/app.css',sha256:'e'.repeat(64)}]};
  const receipt={version:1,kind:'readback',service:'t3',shot:'change-received',mode:'started',
    readAtUnixMs:start+9500,actionAtUnixMs:start+7000,resultId:message,runId:run,threadId:threadRef,
    text:'Check the finished app file too.',evidence:{independent:true,verified:true,method:'t3.thread-read'}};
  const release={result:'passed',releaseCommit:commit,assetHashes:['d'.repeat(64),'e'.repeat(64)].join(',')};
  change.raw?.(raw);change.assets?.(assets);change.receipt?.(receipt);change.release?.(release);
  const rawBytes=JSON.stringify(raw),assetBytes=JSON.stringify(assets),receiptBytes=JSON.stringify(receipt),releaseBytes=JSON.stringify(release);
  const review={version:1,kind:'reviewed-production-prefix',throughMs:10000,failure:'revision-excerpt-selection',privacyAndClaimsReviewed:true,
    rawTimelineSha256:hash(rawBytes),rawAssetsSha256:hash(assetBytes),independentChangeReceiptSha256:hash(receiptBytes),
    releaseVerificationSha256:hash(releaseBytes),releaseCommit:commit};
  change.review?.(review);
  return {rawBytes,assetBytes,receiptBytes,releaseBytes,review};
}
const adapt=input=>reviewedProductionPrefix(input,p=>'live-take/prefix/'+p);

test('a confirmed production Change yields only its checked prefix, while the raw failed result stays unchanged',()=>{
  const input=scenario(),before=input.rawBytes,result=adapt(input);
  assert.equal(input.rawBytes,before);assert.equal(JSON.parse(input.rawBytes).result,'failed');
  assert.equal(result.provenance.sourceResult,'failed');assert.equal(result.provenance.confirmedThrough,'send-change');
  assert.ok(result.frames.every(f=>f.t<=10000));assert.equal(result.frames.length,10);
  assert.ok(result.timeline.events.every(e=>e.t<=10000));
  assert.equal(result.timeline.events.filter(e=>e.kind==='voice').length,1);
});
test('standard import still rejects the failed take and has no generic allow-failed switch',()=>{
  const raw=JSON.parse(scenario().rawBytes);
  assert.throws(()=>adaptRecorderV1(raw,p=>p),/completed, non-rehearsal/);
  assert.throws(()=>adaptRecorderV1(raw,p=>p,{allowFailed:true}),/completed, non-rehearsal/);
});
test('prefix requires its explicit bounded privacy review',()=>{
  assert.throws(()=>adapt(scenario({review:r=>r.privacyAndClaimsReviewed=false})),/explicit bounded/);
  assert.throws(()=>adapt(scenario({review:r=>r.kind='allow-failed'})),/explicit bounded/);
});
test('raw, asset, independent receipt and release-verification bytes are each hash-bound',()=>{
  for(const key of ['rawTimelineSha256','rawAssetsSha256','independentChangeReceiptSha256','releaseVerificationSha256'])
    assert.throws(()=>adapt(scenario({review:r=>r[key]='f'.repeat(64)})),/review hash changed/);
});
test('cutoff must be the exact confirmed Change event, never a later requested bound',()=>{
  assert.throws(()=>adapt(scenario({review:r=>r.throughMs=10001})),/exactly at the confirmed/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events=r.events.filter(e=>e.step!=='send-change')})),/exactly at the confirmed/);
});
test('local, dry-run, uncommitted and non-production recordings cannot become prefixes',()=>{
  for(const patch of [r=>r.environment='LOCAL REHEARSAL — NEVER IMPORT',r=>r.chapter='t3-local',r=>r.productionEligible=false,r=>r.result='passed'])
    assert.throws(()=>adapt(scenario({raw:patch})),/interrupted production T3/);
});
test('network uncertainty and unrelated failure reasons are not accepted',()=>{
  assert.throws(()=>adapt(scenario({raw:r=>r.events.find(e=>e.type==='stopped').reason='network unconfirmed'})),/generic failed/);
});
test('later controls or irreversible action attempts stop bounded prefix recovery',()=>{
  assert.throws(()=>adapt(scenario({raw:r=>r.events.push({elapsed_ms:11000,type:'input',gesture:'tap',label:'Approve'})})),/later actions/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events.push({elapsed_ms:9999,type:'step',step:'approve',state:'start'})})),/later actions/);
});
test('only the independently read Change in the same thread and run is accepted',()=>{
  for(const patch of [r=>r.resultId='fedcba9876543210',r=>r.runId='fedcba9876543210',r=>r.threadId='fedcba9876543210',r=>r.shot='reply-received'])
    assert.throws(()=>adapt(scenario({receipt:patch})),/independently read|observed send/);
  assert.throws(()=>adapt(scenario({receipt:r=>r.evidence.independent=false})),/fresh independent/);
});
test('receipt cannot precede the send or be an unrelated future read',()=>{
  assert.throws(()=>adapt(scenario({receipt:r=>r.readAtUnixMs=start+6500})),/fresh service time|observed send/);
  assert.throws(()=>adapt(scenario({receipt:r=>r.readAtUnixMs=start+20000})),/observed send/);
});
test('release commit, source app, deployed assets and desk code must agree',()=>{
  assert.throws(()=>adapt(scenario({release:r=>r.releaseCommit='f'.repeat(40)})),/release and deployed/);
  assert.throws(()=>adapt(scenario({release:r=>r.assetHashes='f'.repeat(64)})),/release and deployed/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events[0].deskCommit='f'.repeat(40)})),/release and deployed/);
  assert.throws(()=>adapt(scenario({assets:r=>r.source='http://127.0.0.1:4321/'})),/production app/);
});
test('prefix recovery preserves the real microphone and transcript checks',()=>{
  assert.throws(()=>adapt(scenario({raw:r=>r.events.find(e=>e.type==='result'&&e.sdk).sdk.scopeVerified=false})),/test-microphone/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events.find(e=>e.type==='result'&&e.sdk).transcript='Different words'})),/matching speech-to-text/);
});
test('a reviewed prefix cannot be used for Approval, Steer, Reply or a proof claim',()=>{
  for(const shot of ['approve','steer','reply','change-proof','revision'])
    assert.throws(()=>checkPrefixWindow(shot,[{fromMs:1000,ms:2000}],10000),/ends at Change/);
});
test('shots are rejected if they run beyond the reviewed checkpoint',()=>{
  assert.doesNotThrow(()=>checkPrefixWindow('change',[{fromMs:8000,ms:2000}],10000));
  assert.throws(()=>checkPrefixWindow('change',[{fromMs:8000,ms:2001}],10000),/exceeds/);
});

function steerScenario(change={}){
  const base=scenario(),raw=JSON.parse(base.rawBytes);
  raw.events=[
    raw.events[0],
    {elapsed_ms:1000,type:'step',step:'approve',state:'start'},
    {elapsed_ms:2000,type:'input',gesture:'tap',guideLabel:'Approve plan'},
    {elapsed_ms:3500,type:'result',mode:'active',server:{mode:'started'},resultId:'1111111111111111',threadId:threadRef,runId:run,text:'Approved.'},
    {elapsed_ms:4000,type:'step',step:'approve',state:'confirmed',runId:run},
    {elapsed_ms:4100,type:'step',step:'live',state:'start',runId:run},
    {elapsed_ms:4200,type:'step',step:'live',state:'confirmed',runId:run},
    {elapsed_ms:4300,type:'step',step:'steer',state:'start',runId:run},
    {elapsed_ms:4500,type:'input',gesture:'tap',guideLabel:'Steer live'},
    {elapsed_ms:6200,type:'result',label:'Open microphone',observed:true},
    {elapsed_ms:6000,type:'input',gesture:'voice',label:'Speak steer',clip:'voice/steer.wav',
      spokenWords:'When the check fails, name the bad address.',audioRoute:'test-microphone'},
    {elapsed_ms:7500,type:'result',label:'Speak steer',transcript:'When the check fails, name the bad address.',
      server:{mode:'transcribed',engine:'T3',audioUploadStatus:200},
      sdk:{audioFrames:8,speechFrames:5,stoppedAfterSilence:true,scopeVerified:true,testMicrophone:true}},
    {elapsed_ms:9000,type:'result',mode:'active',server:{mode:'steered'},resultId:message,threadId:threadRef,runId:run,text:'Steered.'},
    {elapsed_ms:10000,type:'step',step:'steer',state:'confirmed',runId:run},
    {elapsed_ms:10000,type:'step',step:'read-result',state:'start',runId:run},
    {elapsed_ms:250500,type:'stopped',reason:'expected display text missing: New reply'},
    {elapsed_ms:250501,type:'step',step:'read-result',state:'stopped'},
  ];
  const approval={version:1,kind:'result',service:'t3',shot:'approved-run',mode:'active',verified:true,
    method:'independent provider read',unix_ms:start+2000,actionUnixMs:start+2000,readBackUnixMs:start+3500,
    resultId:'1111111111111111',threadId:threadRef,runId:run,run:{status:'running'},text:'Approved.',
    evidenceCheck:{exactMessage:true,recordedRun:true}};
  const receipt={...approval,shot:'same-run-steer',mode:'steered',resultId:message,
    unix_ms:start+8500,actionUnixMs:start+8500,readBackUnixMs:start+9000,
    text:'When the check fails, name the bad address.',
    evidenceCheck:{exactMessage:true,recordedRun:true,sameRunAsApproval:true,providerSteerEffectCompleted:true}};
  change.raw?.(raw);change.approval?.(approval);change.receipt?.(receipt);
  const rawBytes=JSON.stringify(raw),approvalBytes=JSON.stringify(approval),receiptBytes=JSON.stringify(receipt);
  const review={...base.review,failure:'result-wait-timeout',rawTimelineSha256:hash(rawBytes),
    independentChangeReceiptSha256:undefined,independentSteerReceiptSha256:hash(receiptBytes),
    independentApprovalReceiptSha256:hash(approvalBytes)};
  change.review?.(review);
  return {...base,rawBytes,approvalBytes,receiptBytes,review};
}
test('actual four-minute result timeout yields only the separately verified Approve/Steer prefix',()=>{
  const input=steerScenario(),out=adapt(input);
  assert.equal(JSON.parse(input.rawBytes).result,'failed');
  assert.equal(out.provenance.failure,'result-wait-timeout');
  assert.equal(out.provenance.confirmedThrough,'steer');
  assert.equal(out.provenance.runId,run);
  assert.ok(out.frames.every(f=>f.t<=10000));assert.ok(out.timeline.events.every(e=>e.t<=10000));
  // Arrival-order callbacks do not shift the microphone's actual source clock.
  assert.equal(out.timeline.events.find(e=>e.kind==='voice').t,6000);
  assert.ok(out.timeline.events.findIndex(e=>e.kind==='voice')<out.timeline.events.findIndex(e=>e.t===6200));
});
test('Steer timeout review requires both independent receipt hashes and explicit provider effect',()=>{
  for(const key of ['independentSteerReceiptSha256','independentApprovalReceiptSha256'])
    assert.throws(()=>adapt(steerScenario({review:r=>r[key]='f'.repeat(64)})),/review hash changed/);
  const noApproval=steerScenario();delete noApproval.approvalBytes;
  assert.throws(()=>adapt(noApproval),/review hash changed/);
  for(const patch of [r=>r.evidenceCheck.providerSteerEffectCompleted=false,r=>r.evidenceCheck.sameRunAsApproval=false,r=>r.method='send response'])
    assert.throws(()=>adapt(steerScenario({receipt:patch})),/independent provider|provider effect/);
});
test('Steer prefix rejects different approved run, mismatched receipt, retries and later actions',()=>{
  assert.throws(()=>adapt(steerScenario({approval:r=>r.runId='f'.repeat(16)})),/same approved running run/);
  assert.throws(()=>adapt(steerScenario({receipt:r=>r.resultId='f'.repeat(16)})),/observed send/);
  for(const event of [
    {elapsed_ms:9001,type:'step',step:'steer',state:'start'},
    {elapsed_ms:10001,type:'input',gesture:'tap',label:'Reply'},
    {elapsed_ms:9001,type:'step',step:'reply',state:'start'},
  ])assert.throws(()=>adapt(steerScenario({raw:r=>r.events.push(event)})),/retries|later actions/);
});
test('Steer prefix rejects unrelated failures, short waits and nonproduction sources',()=>{
  assert.throws(()=>adapt(steerScenario({raw:r=>r.events.find(e=>e.type==='stopped').reason='network failed'})),/generic failed/);
  assert.throws(()=>adapt(steerScenario({raw:r=>r.events.find(e=>e.type==='stopped').elapsed_ms=20000})),/generic failed/);
  assert.throws(()=>adapt(steerScenario({raw:r=>r.productionEligible=false})),/interrupted production/);
  assert.throws(()=>adapt(steerScenario({raw:r=>r.environment='local'})),/interrupted production/);
  assert.throws(()=>adapt(steerScenario({review:r=>r.throughMs=10001})),/exactly at the confirmed/);
});
test('Steer prefix cannot supply original reading, a Change, a Reply, proof claims or later frames',()=>{
  for(const id of ['revision','approve','live','steer'])assert.doesNotThrow(()=>checkPrefixWindow(id,[{fromMs:1000,ms:2000}],10000,'steer'));
  for(const id of ['small-screen','read','change','reply','steer-proof'])
    assert.throws(()=>checkPrefixWindow(id,[{fromMs:1000,ms:2000}],10000,'steer'),/ends at Steer/);
  assert.throws(()=>checkPrefixWindow('steer',[{fromMs:9999,ms:1200}],10000,'steer'),/exceeds/);
});
