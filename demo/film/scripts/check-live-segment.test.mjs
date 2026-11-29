import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {reviewedGmailSegment} from '../src/pinpoint-live/segment.ts';
import {material} from '../src/pinpoint-live/material.ts';
const hash=s=>createHash('sha256').update(s).digest('hex'),start=1700000000000,commit='a'.repeat(40);
function scenario(change={}){
  const raw={version:1,clock:'monotonic elapsed_ms',result:'passed',chapter:'gmail',environment:'live production',productionEligible:true,startedAtUnixMs:start,
    frames:[...Array.from({length:12},(_,i)=>({segment:1,elapsed_ms:(i+1)*1000,file:`frames/${i+1}.png`})),{segment:2,elapsed_ms:20000,file:'frames/13.png'}],
    events:[
      {type:'result',elapsed_ms:10,label:'Desk listener verified locally with lsof',deskCommit:commit,binding:'127.0.0.1 only (lsof)'},
      {type:'input',elapsed_ms:2000,gesture:'tap',guideLabel:'Record change'},
      {type:'input',elapsed_ms:3500,gesture:'voice',label:'Speak correction',spokenWords:material.gmail.spoken,clip:'voice/gmail.wav',audioRoute:'test-microphone'},
      {type:'result',elapsed_ms:7500,label:'Speak correction',transcript:material.gmail.spoken,
        server:{mode:'transcribed',engine:'T3',audioUploadStatus:200},sdk:{audioFrames:10,speechFrames:7,stoppedAfterSilence:true,scopeVerified:true,testMicrophone:true}},
      {type:'result',elapsed_ms:19000,label:'Verified visible To: you before countdown and exact self-only recipient',server:{mode:'self-only',attachments:0}},
      {type:'input',elapsed_ms:20000,gesture:'tap',guideLabel:'Send email'},
      {type:'result',elapsed_ms:25000,mode:'self-sent',resultId:'sent1',text:'Install the beta using the QR code.'},
    ]};
  const receipt={version:1,kind:'result',service:'gmail',shot:'gmail-sent',mode:'self-sent',verified:true,method:'independent provider read',
    unix_ms:start+24000,actionUnixMs:start+24000,readBackUnixMs:start+25000,resultId:'sent1',text:'Install the beta using the QR code.',
    selfOnly:true,inSent:true,evidenceCheck:{directByMessageId:true,exactChangedSentence:true,selfOnly:true,inSent:true}};
  const assets={readerBuild:true,source:'https://pinpoint.qolso.com/app/',operatorScriptSha256:'b'.repeat(64),originalHtmlSha256:'c'.repeat(64),
    assets:[{path:'/app/assets/app.js',sha256:'d'.repeat(64)},{path:'/app/assets/app.css',sha256:'e'.repeat(64)}]};
  const release={result:'passed',releaseCommit:commit,assetHashes:['d'.repeat(64),'e'.repeat(64)].join(',')};
  change.raw?.(raw);change.receipt?.(receipt);change.assets?.(assets);change.release?.(release);
  const rawBytes=JSON.stringify(raw),receiptBytes=JSON.stringify(receipt),assetBytes=JSON.stringify(assets),releaseBytes=JSON.stringify(release);
  const review={version:1,kind:'reviewed-production-segment',segment:1,fromMs:1000,throughMs:12000,privacyAndClaimsReviewed:true,
    rawTimelineSha256:hash(rawBytes),rawAssetsSha256:hash(assetBytes),independentSentReceiptSha256:hash(receiptBytes),
    releaseVerificationSha256:hash(releaseBytes),releaseCommit:commit};
  change.review?.(review);return {rawBytes,receiptBytes,assetBytes,releaseBytes,review};
}
const adapt=s=>reviewedGmailSegment(s,p=>'live-take/gmail/'+p);
test('successful privacy-paused source imports only its continuous correction segment, not the off-screen Send',()=>{
  const input=scenario(),out=adapt(input);
  assert.equal(JSON.parse(input.rawBytes).result,'passed');
  assert.equal(out.frames.length,12);assert.ok(out.timeline.events.every(e=>e.t>=1000&&e.t<=12000));
  assert.equal(out.timeline.events.filter(e=>e.kind==='voice').length,1);
  assert.ok(!out.timeline.events.some(e=>e.label==='Send email'));
  assert.equal(out.provenance.sentResultId,'sent1');assert.equal(out.provenance.disclosure,'Voice correction · Send not shown.');
});
test('segment requires explicit review and all source, release and receipt hashes',()=>{
  assert.throws(()=>adapt(scenario({review:r=>r.privacyAndClaimsReviewed=false})),/explicit bounded/);
  for(const key of ['rawTimelineSha256','rawAssetsSha256','independentSentReceiptSha256','releaseVerificationSha256'])
    assert.throws(()=>adapt(scenario({review:r=>r[key]='f'.repeat(64)})),/review hash changed/);
});
test('segment rejects failed, local, other-app or unverified-release sources',()=>{
  for(const patch of [r=>r.result='failed',r=>r.environment='local',r=>r.chapter='t3',r=>r.productionEligible=false])
    assert.throws(()=>adapt(scenario({raw:patch})),/successful production Gmail/);
  assert.throws(()=>adapt(scenario({release:r=>r.releaseCommit='f'.repeat(40)})),/release and deployed/);
});
test('segment cannot include the privacy hole, missing native frames, changed boundary or later actions',()=>{
  assert.throws(()=>adapt(scenario({raw:r=>r.frames[5].elapsed_ms=6500})),/continuously captured/);
  assert.throws(()=>adapt(scenario({review:r=>r.throughMs=20000})),/continuously captured/);
  assert.throws(()=>adapt(scenario({review:r=>r.fromMs=1001})),/continuously captured/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events.push({type:'input',elapsed_ms:9000,gesture:'tap',label:'Send email'})})),/correction-only/);
});
test('off-screen Send still requires exact independent Sent read, self-only review and no retries',()=>{
  for(const patch of [r=>r.resultId='wrong',r=>r.selfOnly=false,r=>r.inSent=false,r=>r.evidenceCheck.directByMessageId=false])
    assert.throws(()=>adapt(scenario({receipt:patch})),/independent provider|independent self-only/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events=r.events.filter(e=>!e.label?.startsWith('Verified visible To:'))})),/independent self-only/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events.push({type:'input',elapsed_ms:21000,gesture:'tap',guideLabel:'Send email'})})),/independent self-only/);
});
test('bounded segment preserves exact speech and real microphone verification',()=>{
  assert.throws(()=>adapt(scenario({raw:r=>r.events.find(e=>e.sdk).sdk.scopeVerified=false})),/test-microphone/);
  assert.throws(()=>adapt(scenario({raw:r=>r.events.find(e=>e.transcript).transcript='Different words'})),/matching speech-to-text/);
});
