import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptProofClock, adaptRecorderV1, adaptTimeline} from '../src/pinpoint-live/timeline.ts';
import {checkLayout, compileEdit, elapsedLabel, guidesFor, toFrame} from '../src/pinpoint-live/edit.ts';
import {requiredDisclosure,story,storyFor} from '../src/pinpoint-live/data.ts';
import {parseReadback,publicAnswerBody} from '../src/pinpoint-live/readback.ts';
import {answerWords,material} from '../src/pinpoint-live/material.ts';

// In-memory evidence stubs exercise the final validator, never the renderer.
function fixture(){
  const original={wordCount:494,sha256:'local-answer-fingerprint',publicBody:material.change.before};
  const manifest={shots:{},takes:{},claims:{},originalAnswer:{sha256:original.sha256,threadId:'t1'},review:{releaseCode:true,privacyAndClaimsReviewed:true,sha256:{}}};
  const takes={}, audio={}, records={};
  for(const b of story){
    if(b.narration)audio[b.id]={src:'voice.wav',atMs:350,ms:600};
    if(!['display','proof'].includes(b.view))continue;
    const proof=b.view==='proof';
    const take={path:`live-take/${b.id}.${proof?'png':'mp4'}`,timeline:`live-take/${b.id}.json`,
      width:proof?1280:576,height:proof?720:288,surface:proof?b.service:'g2-simulator',
      videoZeroMs:0,events:[],durationMs:100000};
    takes[b.id]=take;
    manifest.takes[b.id]=take;
    const source={take:b.id,fromMs:1000};
    manifest.shots[b.id]={source};
    if(proof){
      const fragment=`Confirmed ${b.evidence} step`;
      const actual=b.id==='long-plan'?material.change.before:b.id==='notion-before'?material.notion.before:
        b.id==='gmail-before'?material.gmail.before:fragment;
      take.events.push({t:1700,kind:'result',resultId:b.evidence,text:actual,
        runId:'r1',threadId:'t1',mode:b.id==='gmail-after'?'self-sent':b.id==='notion-after'?'block-comment':b.id==='steer-proof'?'steered':'active'});
      manifest.claims[b.evidence]={take:b.id,resultId:b.evidence,visible:actual};
      source.focus={x:100,y:250,w:400,h:120};
    }else if(b.id==='read'){
      take.events.push({t:9000,kind:'screen',mode:'auto'},{t:17500,kind:'screen',mode:'auto'});
      source.focus={x:20,y:110,w:440,h:36}; source.focusAfterMs=11000; source.focusForMs=4000;
    }else if(['change','approve','steer','reply','notion-action','gmail-action'].includes(b.id)){
      if(b.id==='reply')take.events.push({t:1300,kind:'result',mode:'completed',text:'A result',runId:'r1'});
      if(b.id==='change')take.events.push({t:1850,kind:'input',gesture:'tap',label:'Pick this line'});
      if(b.id==='steer'||b.id==='reply')take.events.push({t:1450,kind:'input',gesture:'tap',
        label:b.id==='steer'?'Steer live':'Reply'});
      if(b.id!=='approve'){
        const p=`live-take/${b.id}.wav`;
        audio[p]={src:p,atMs:0,ms:900};
        const line=b.id==='notion-action'?material.notion.spoken:b.id==='gmail-action'?material.gmail.spoken:material[b.id].spoken;
        take.events.push({t:b.id==='change'?3950:2750,kind:'voice',audio:p,text:line,
          voiceProof:{source:'prepared-clip',route:'test-microphone',engine:'T3',
            audioFrames:90,speechFrames:75,stoppedAfterSilence:true,audioUploadStatus:200,scopeVerified:true}});
      }
      if(b.id==='steer'||b.id==='reply')take.events.push({t:4800,kind:'result',
        delivery:b.id==='steer'?'steered':'started',runId:'r1',resultId:b.id==='steer'?'same-run-steer':'reply-received'});
      else take.events.push({t:b.id==='change'?5900:4800,kind:'input',gesture:'tap',label:b.id==='approve'?'Approve plan':'send'});
    }
  }
  return {manifest,takes,audio,records,edit:()=>compileEdit('final',manifest,takes,audio,undefined,original,records)};
}
function gmailSegmentFixture(){
  const f=fixture(),take=f.takes['gmail-action'];
  take.reviewedSegment={review:'live-take/gmail/review.json',fromMs:0,throughMs:100000,sentResultId:'gmail-sent'};
  take.events=take.events.filter(e=>!(e.kind==='input'&&/send/i.test(e.label??'')));
  f.manifest.shots['gmail-action'].caption='Voice correction · Send not shown.';
  f.manifest.shots['gmail-after']={proof:{kind:'readback',record:'sent'}};
  f.records.sent={version:1,kind:'readback',service:'gmail',shot:'gmail-sent',readAtUnixMs:1700000000000,
    actionAtUnixMs:1699999999000,resultId:'gmail-sent',text:f.manifest.claims['gmail-sent'].visible,mode:'self-sent',
    evidence:{independent:true,verified:true,method:'gmail.sent-message-get'}};
  return f;
}
test('an explicitly disclosed Gmail correction segment uses the actual independent Sent card, not a fake native Send guide',()=>{
  const f=gmailSegmentFixture(),cut=f.edit(),beat=cut.beats.find(b=>b.id==='gmail-action');
  assert.equal(beat.caption,'Voice correction · Send not shown.');
  assert.ok(beat.guides.every(g=>!/send/i.test(g.result)));
  assert.equal(cut.beats.find(b=>b.id==='gmail-after').proofDesign,'readback');
});
test('correction-only Gmail edit rejects hidden disclosure, invented Send guide, other proof and excess capture range',()=>{
  for(const [patch,pattern]of [
    [f=>f.manifest.shots['gmail-action'].caption='Edited email.',/clearly disclose/],
    [f=>f.takes['gmail-action'].events.push({t:4800,kind:'input',gesture:'tap',label:'Send email'}),/invent a native Send/],
    [f=>f.takes['gmail-action'].reviewedSegment.throughMs=2000,/correction-only/],
    [f=>f.takes['gmail-action'].reviewedSegment.sentResultId='another-message',/exact independently/],
    [f=>f.manifest.shots['gmail-after']={source:{take:'gmail-after',fromMs:1000,focus:{x:100,y:250,w:400,h:120}}},/exact independently/],
  ]){const f=gmailSegmentFixture();patch(f);assert.throws(f.edit,pattern);}
});
test('later completed-answer page retains its real result clock and rejects intervening outputs or actions',()=>{
  const f=fixture(),take=f.takes.reply;
  take.events.find(e=>e.mode==='completed').t=100;
  take.events.push({t:500,kind:'screen',screen:'reader',mode:'auto'});take.events.sort((a,b)=>a.t-b.t);
  assert.doesNotThrow(f.edit);
  for(const event of [{t:700,kind:'input',gesture:'tap',label:'Other action'},
    {t:700,kind:'result',mode:'revision',text:'Different answer'}]){
    const g=fixture(),t=g.takes.reply;t.events.find(e=>e.mode==='completed').t=100;
    t.events.push({t:500,kind:'screen',screen:'reader',mode:'auto'},event);t.events.sort((a,b)=>a.t-b.t);
    assert.throws(g.edit,/same observed completed answer/);
  }
});
test('long measured waits use readable minutes and seconds rather than unexplained large seconds',()=>{
  assert.equal(elapsedLabel(4600),'5 s later');assert.equal(elapsedLabel(85000),'1m 25s later');
  assert.equal(elapsedLabel(886302),'14m 46s later');assert.equal(elapsedLabel(120000),'2m later');
});
test('final native READ preserves thirty continuous quiet seconds, not just thirty seconds under narration',()=>{
  const f=fixture();f.audio.read.ms=4000;
  assert.throws(f.edit,/continuous seconds of quiet/);
});
test('preview is 174.4 seconds, has separate caption and guide zones, and no final approval',()=>{
  const preview=compileEdit('preview');
  assert.equal(preview.durationMs,174400);
  assert.equal(preview.beats[0].id,'long-plan');
  assert.match(preview.beats[0].caption,/\?$/);
  assert.equal(preview.voiceDisclosure,undefined);
  assert.equal(preview.checked,undefined);
  assert.equal(preview.beats.filter(b=>b.id==='read')[0].ms,33000);
  assert.doesNotThrow(()=>checkLayout(preview));
});
test('final fails closed with no verified takes',()=>{
  assert.throws(()=>compileEdit('final'),/reviewed real takes/);
  const f=fixture(); delete f.manifest.claims['gmail-sent'];
  assert.throws(f.edit,/missing reviewed proof/);
});
test('verified data resolves to a final cut, counts words and binds guides to exact input frames',()=>{
  const f=fixture(), edit=f.edit();
  assert.equal(edit.mode,'final');
  assert.equal(edit.checked,true);
  assert.equal(edit.beats.find(b=>b.id==='long-plan').wordCount,494);
  const change=edit.beats.find(b=>b.id==='change');
  assert.equal(change.guides[0].label,'Tap');
  assert.equal(change.guides[0].result,'Picks this sentence');
  assert.equal(toFrame(change.guides[0].atMs),toFrame(f.takes.change.events[0].t-1000));
  assert.ok(change.guides.every(g=>toFrame(g.stopMs)-toFrame(g.startMs)>=36));
  assert.ok(edit.endReceipt.includes('Test email sent to myself'));
  assert.equal(edit.voiceDisclosure,
    'Glasses view: Even Hub simulator. Voice: prepared clips through a test microphone, transcribed by real speech-to-text.');
});
test('rejects editorial labels, overfast captions, overlapped speech and stacked guides',()=>{
  for (const [alter,re] of [
    [f=>f.manifest.shots.change.caption='PLACEHOLDER',/unapproved label/],
    [f=>f.manifest.shots['notion-before'].caption='Text '.repeat(30),/17 characters/],
    [f=>f.audio.steer.ms=3800,/overlapping voices/],
    [f=>f.takes.steer.events[0].t=2400,/gesture guides overlap/],
    [f=>f.manifest.shots['notion-before'].ms=11900,/under 3:00/],
  ]){
    const f=fixture(); alter(f);
    assert.throws(f.edit,re);
  }
});

function judgeFixture(){
  const f=fixture();f.manifest.edition='judges';f.manifest.connectionReview='live-take/connect/review.json';
  const lengths={'long-plan':4000,hook:9200,read:34000,'change-proof':4000,revision:6800,approve:5600,started:3100,steer:9006,
    'steer-proof':4300,reply:12800,'reply-proof':4000,'notion-action':10000,'notion-after':4000,'gmail-action':8000,'gmail-after':3400};
  for(const [id,ms]of Object.entries(lengths))f.manifest.shots[id]={...f.manifest.shots[id],ms};
  for(const [id,stage]of [['setup-connect','form'],['setup-ready','inbox']]){
    const t={path:`live-take/${stage}.png`,timeline:`live-take/${stage}.json`,width:576,height:288,surface:'connection',connectionStage:stage,videoZeroMs:0,events:[],durationMs:0};
    f.takes[stage]=t;f.manifest.takes[stage]=t;f.manifest.shots[id]={source:{take:stage,fromMs:0}};
  }
  f.takes.reply.events.find(e=>e.mode==='completed').text='The release check reads the manifest inside the finished file. On the old package, it failed and named both bad addresses.';
  return f;
}
test('judge edit adds only setup/value/result context, keeps real reading/actions, and remains below three minutes',()=>{
  const f=judgeFixture(),cut=f.edit();
  assert.equal(cut.edition,'judges');assert.equal(cut.beats.filter(b=>b.view==='setup').length,4);
  assert.equal(cut.beats.find(b=>b.id==='read').ms,34000);
  assert.ok(!cut.beats.some(b=>['change-why','reply-why'].includes(b.id)));
  assert.match(cut.beats.find(b=>b.id==='hook').narration,/T3 work already running on my Mac/);
  assert.match(cut.endReceipt,/Package check implemented and checked/);
  assert.ok(cut.durationMs<180000);
});
test('judge setup fails closed on missing source review, wrong state or an undisclosed privacy cut',()=>{
  for(const [patch,re]of [[f=>delete f.manifest.connectionReview,/reviewed real connection/],
    [f=>f.takes.form.connectionStage='inbox',/exact captured connection state/],
    [f=>f.manifest.shots['setup-connect'].caption='Connected now.',/privacy cut must be explicit/],
    [f=>f.takes.reply.events.find(e=>e.mode==='completed').text='All done.',/actual completed output/]]){
    const f=judgeFixture();patch(f);assert.throws(f.edit,re);
  }
});
test('rejects queued steers, mismatched run or thread IDs, and changed quote',()=>{
  for(const [alter,re] of [
    [f=>f.takes['steer-proof'].events[0].mode='queued',/server result steered and the same running T3 run ID/],
    [f=>f.takes['steer-proof'].events[0].runId='r2',/server result steered and the same running T3 run ID/],
    [f=>f.takes['change-proof'].events[0].threadId='t2',/same release thread/],
    [f=>f.manifest.claims['revised-plan'].visible='unseen quote',/visible quote/],
  ]){
    const f=fixture();alter(f);assert.throws(f.edit,re);
  }
});
test('keeps reading continuous and waits timestamped without hiding actions',()=>{
  const f=fixture(), change=f.manifest.shots.change.source;
  change.spans=[{fromMs:1000,ms:6000},{fromMs:19000,ms:11000}];
  const beat=f.edit().beats.find(b=>b.id==='change');
  assert.deepEqual(beat.waits,[{atMs:6000,ms:2300,label:'12 s later'}]);
  f.takes.change.events.push({t:9000,kind:'input',gesture:'tap',label:'Open menu'});
  assert.throws(f.edit,/must not hide an interaction/);
  const g=fixture();g.takes.read.events.pop();assert.throws(g.edit,/two automatic turns/);
});
test('adapter uses monotonic recorder time, respects real actions and verifies transcribed voice',()=>{
  const raw={version:1,clock:'unix_ms (Mac) + monotonic elapsed_ms',result:'passed',chapter:'t3',
    frames:[{elapsed_ms:90,file:'frames/000001.png'},{elapsed_ms:180,file:'frames/000002.png'}],
    events:[{elapsed_ms:500,type:'input',gesture:'swipe-down',guideLabel:'Go to line'},
      {elapsed_ms:3000,type:'input',gesture:'voice',label:'Dictate',spokenWords:'Say this.',source:'prepared clip through test microphone SDK audio events',audioRoute:'test-microphone',clip:'voice/take.wav'},
      {elapsed_ms:4750,type:'result',label:'Dictate',transcript:'Say this',server:{mode:'transcribed',engine:'T3',audioUploadStatus:200,id:'known-thread'},
        sdk:{audioFrames:65,speechFrames:50,stoppedAfterSilence:true,scopeVerified:true}},
      {elapsed_ms:7000,type:'screen',mode:'auto'}]};
  const adapted=adaptRecorderV1(raw,p=>`live-take/${p}`);
  assert.deepEqual(adapted.frames.map(f=>f.t),[90,180]);
  const g=guidesFor(adapted.timeline.events,0,8000);
  assert.deepEqual(g.map(x=>[x.atMs,x.label,x.result]),[[500,'Swipe down','Go to line'],[3000,'Voice','Adds the note']]);
  assert.equal(adapted.timeline.events[1].audio,'live-take/voice/take.wav');
  assert.throws(()=>adaptRecorderV1({...raw,chapter:'rehearsal'},p=>p),/non-rehearsal/);
  delete raw.events[2].transcript;
  raw.events.splice(3,0,{elapsed_ms:6000,type:'result',threadId:'known-thread',transcript:'Say this',server:{mode:'anchored'}});
  assert.equal(adaptRecorderV1(raw,p=>p).timeline.events.find(e=>e.kind==='voice').text,'Say this');
  raw.events[2].server.audioUploadStatus=500;
  assert.throws(()=>adaptRecorderV1(raw,p=>p),/test-microphone SDK events/);
  raw.events[2].server.audioUploadStatus=200;
  raw.events[3].threadId='wrong-thread';
  assert.throws(()=>adaptRecorderV1(raw,p=>p),/matching speech-to-text result/);
  raw.events[2].transcript='Different words';
  assert.throws(()=>adaptRecorderV1(raw,p=>p),/matching speech-to-text result/);
  assert.throws(()=>adaptTimeline({clock:'ms',events:[{t:300,kind:'screen'},{t:200,kind:'screen'}]}),/Invalid recorder event/);
});

test('missing live transcription or a different original answer blocks the final claims',()=>{
  const f=fixture(); delete f.takes.change.events[1].voiceProof;
  assert.throws(f.edit,/missing evidence.*speech-to-text/);
  const g=fixture(); g.manifest.originalAnswer.sha256='different';
  assert.throws(g.edit,/Verify the complete original T3 answer/);
  const h=fixture(); h.takes.reply.events.find(e=>e.kind==='voice').text='I tested it on a phone.';
  assert.throws(h.edit,/action needs the exact recorded line/);
});
test('uses only visible text for the word count and ignores standalone switches',()=>{
  assert.equal(answerWords('# One two\n- [Three four](private-destination) `?one=two`\n- five'),5);
});
test('browser proof wall time aligns to the actual result frame or a reviewed still',()=>{
  const origin=1000000;
  const e={kind:'result',unix_ms:origin+1450,text:'Confirmed',resultId:'r1'};
  assert.equal(adaptProofClock({events:[e]},origin,3000).events[0].t,1450);
  assert.equal(adaptProofClock({events:[e]},origin+1450,0,true).events[0].t,0);
  assert.throws(()=>adaptProofClock({events:[e]},origin,1000),/within this recording/);
  assert.throws(()=>adaptProofClock({events:[e]},origin,0,true),/within this recording/);
  const f=fixture();
  f.takes['change-proof'].startedAtUnixMs=origin;
  f.takes.revision.startedAtUnixMs=origin+42000;
  f.manifest.shots.revision.wait={from:{take:'change-proof',atMs:1700},to:{take:'revision',atMs:1700}};
  assert.equal(f.edit().beats.find(b=>b.id==='revision').waits[0].label,'42 s later');
});

test('does not confuse a general sent message or a page-level note with the exact demo results',()=>{
  const f=fixture();f.takes['gmail-after'].events[0].mode='sent';
  assert.throws(f.edit,/verified self-only test message/);
  const g=fixture();g.takes['notion-after'].events[0].mode='comment';
  assert.throws(g.edit,/verified comment on the exact block/);
});

test('SDK audio can submit on silence without inventing a Send tap',()=>{
  const f=fixture();
  const edit=f.edit();
  assert.deepEqual(edit.beats.find(b=>b.id==='steer').guides.map(g=>g.label),['Tap','Voice']);
  f.takes.steer.events[2].delivery='queued';
  assert.throws(f.edit,/missing actual action or observed delivery receipt/);
  const g=fixture();
  g.takes.reply.events[3].resultId='different-message';
  assert.throws(g.edit,/match the results observed during the G2 take/);
});

test('every steer receipt must be explicitly steered and name the approved run',()=>{
  for(const mode of ['started','queued',undefined,'active']){
    const f=fixture();f.takes['steer-proof'].events[0].mode=mode;
    assert.throws(f.edit,/server result steered and the same running T3 run ID/);
  }
  for(const delivery of ['started','queued',undefined]){
    const f=fixture();f.takes.steer.events[2].delivery=delivery;
    assert.throws(f.edit,/missing actual action or observed delivery receipt/);
  }
  const f=fixture();f.takes.steer.events[2].runId='different-run';
  assert.throws(f.edit,/server result steered and the same running T3 run ID/);
});
test('the required two-line voice disclosure cannot be omitted or held too briefly',()=>{
  const f=fixture(),cut=f.edit();
  assert.equal(cut.voiceDisclosure,requiredDisclosure);
  delete cut.voiceDisclosure;
  assert.throws(()=>checkLayout(cut),/show the full test-microphone disclosure/);
  const g=fixture();
  g.manifest.shots.close={ms:8500};
  assert.throws(g.edit,/show the full test-microphone disclosure/);
  const h=fixture();
  h.takes.change.events.find(e=>e.kind==='voice').voiceProof.route='unspecified';
  assert.throws(h.edit,/missing evidence.*test microphone/);
});

function recordFor(f,id,method){
  const def=story.find(b=>b.id===id);
  const receipt=f.takes[id].events[0];
  const raw={version:1,kind:'readback',service:def.service,shot:def.evidence,resultId:receipt.resultId,
    readAtUnixMs:1_795_967_262_000,actionAtUnixMs:1_795_967_261_000,text:receipt.text,
    mode:receipt.mode,threadId:receipt.threadId,runId:receipt.runId,
    sourceSha256:f.manifest.originalAnswer.sha256,evidence:{independent:true,verified:true,method}};
  return raw;
}
function useReadback(f,id,raw){
  f.records[id]=parseReadback(raw);
  f.manifest.shots[id]={proof:{kind:'readback',record:id}};
  f.manifest.claims[raw.shot].visible=raw.text;
}
test('a mix of real screen and exact service readback resolves without losing receipt checks',()=>{
  const f=fixture();
  useReadback(f,'long-plan',recordFor(f,'long-plan','t3.thread-read'));
  useReadback(f,'steer-proof',recordFor(f,'steer-proof','t3.thread-read'));
  useReadback(f,'notion-after',recordFor(f,'notion-after','notion.block-comments-list'));
  useReadback(f,'gmail-after',recordFor(f,'gmail-after','gmail.sent-message-get'));
  const cut=f.edit();
  assert.equal(cut.beats.find(b=>b.id==='long-plan').readback.fullAnswer,true);
  assert.equal(cut.beats.find(b=>b.id==='started').proofDesign,'screen');
  assert.equal(cut.beats.find(b=>b.id==='steer-proof').readback.fact,'Same run as the approval.');
  assert.equal(cut.beats.find(b=>b.id==='notion-after').readback.fact,'On this exact paragraph.');
  assert.equal(cut.beats.find(b=>b.id==='gmail-after').readback.excerpt,false);
  f.records['steer-proof'].mode='started';
  assert.throws(f.edit,/server result steered/);
});
test('an excerpt is labelled, but wrong source, time, shot and screen language fail',()=>{
  const f=fixture();
  const raw=recordFor(f,'steer-proof','t3.thread-read');
  assert.throws(()=>parseReadback({...raw,evidence:{...raw.evidence,method:'pinpoint.send'}}),/not a send response/);
  assert.throws(()=>parseReadback({...raw,readAtUnixMs:raw.actionAtUnixMs-1}),/fresh service time/);
  useReadback(f,'steer-proof',raw);
  f.manifest.claims['same-run-steer'].visible=raw.text.slice(0,9);
  assert.equal(f.edit().beats.find(b=>b.id==='steer-proof').readback.excerpt,true);
  f.manifest.shots['steer-proof'].caption='Here it is in T3 Code.';
  assert.throws(f.edit,/screen-recording language/);
  delete f.manifest.shots['steer-proof'].caption;
  f.records['steer-proof'].shot='reply-received';
  assert.throws(f.edit,/missing or mismatched independent service readback/);
  delete f.records['steer-proof'];
  assert.throws(f.edit,/missing or mismatched independent service readback/);
});
test('opening typesets the original prose without showing hidden targets',()=>{
  const body=publicAnswerBody('## Finding\n\nUse the [current manifest](file:///private/hidden) and `https://127.0.0.1:9999` only as directed.\n\nKeep **actual words**.');
  assert.doesNotMatch(body,/file:|private|https:|127/);
  assert.match(body,/Finding/);
  assert.match(body,/current manifest/);
  assert.match(body,/Keep actual words\./);
});

test('imports the recorder native result shape and rejects unverified status flags',()=>{
  const source={version:1,kind:'result',service:'t3',shot:'same-run-steer',mode:'steered',verified:true,
    method:'independent provider read',actionUnixMs:1795961221000,readBackUnixMs:1795961222000,
    resultId:'0fe92bbf0f031ea1',threadId:'b5ad22a379dcb045',runId:'13c571f5830811df',
    text:material.steer.spoken,excerpt:true,evidenceCheck:{exactMessage:true,recordedRun:true,
      sameRunAsApproval:true,providerSteerEffectCompleted:true}};
  const r=parseReadback(source);
  assert.equal(r.evidence.method,'t3.thread-read');
  assert.equal(r.excerpt,true);
  assert.throws(()=>parseReadback({...source,evidenceCheck:{...source.evidenceCheck,providerSteerEffectCompleted:false}}),/exact proof/);
  const original=parseReadback({...source,shot:'original-answer',mode:'original',text:material.change.before});
  assert.equal(original.shot,'original-plan');
  const before={...source,service:'gmail',shot:'gmail-before',mode:'before',text:material.gmail.before,
    evidenceCheck:{exactDraftIdentity:true,exactPreparedSentence:true,selfOnly:true,inSent:false}};
  assert.equal(parseReadback(before).evidence.method,'gmail.draft-get');
  assert.throws(()=>parseReadback({...before,evidenceCheck:{...before.evidenceCheck,selfOnly:false}}),/exact proof/);
  assert.equal(parseReadback({...before,service:'notion',shot:'notion-before',evidenceCheck:{
    exactBlockParent:true,exactPreparedSentence:true}}).evidence.method,'notion.block-get');
});
test('every proof shot can select a readback, with the original captured G2 windows retained',()=>{
  const f=fixture();
  for(const b of story.filter(b=>b.view==='proof')){
    const method=b.service==='t3'?'t3.thread-read':b.id==='notion-before'?'notion.block-get':
      b.id==='notion-after'?'notion.block-comments-list':b.id==='gmail-before'?'gmail.draft-get':'gmail.sent-message-get';
    useReadback(f,b.id,recordFor(f,b.id,method));
    delete f.takes[b.id];
  }
  assert.ok(f.edit().beats.filter(b=>b.view==='proof').every(b=>b.proofDesign==='readback'&&!b.capture));
});

test('READ accepts a native outline and an explicit labelled jump without depending on a footer or page number',()=>{
  const f=fixture(), take=f.takes.read;
  take.events=[
    {t:1000,kind:'screen',screen:'outline'},
    {t:7000,kind:'screen',screen:'reader',mode:'auto'},
    {t:23000,kind:'screen',screen:'reader',mode:'auto'},
  ];
  const source=f.manifest.shots.read.source;
  source.spans=[{fromMs:1000,ms:10000},{fromMs:19000,ms:23000}];
  delete source.focus;
  const beat=f.edit().beats.find(b=>b.id==='read');
  assert.equal(beat.autoReadAtMs,6000);
  assert.equal(beat.waits[0].label,'8 s later');
  assert.equal(beat.readFocus,undefined);
  take.events.splice(2,0,{t:12000,kind:'input',gesture:'tap',label:'Open section'});
  assert.throws(f.edit,/not hide an interaction/);
});
test('preview-only native assets and optics overrides never pass the final check',()=>{
  const f=fixture(), film=f.edit();
  film.beats.find(b=>b.id==='read').capture.path='preview-native/rehearsal/page-08.png';
  assert.throws(()=>checkLayout(film),/cannot use native sample frames/);
  const o=f.edit();o.opticsQA={look:'after'};
  assert.throws(()=>checkLayout(o),/cannot use native sample frames/);
});
