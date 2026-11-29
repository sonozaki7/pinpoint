import {
  boxes, fps, story, storyFor, previewEvents, nativePreview, requiredDisclosure, disclosureStartMs,
  type FilmProps, type ResolvedBeat, type RecordedTake, type TakeManifest,
  type ShotId, type StoryBeat, type Guide, type VoiceFile, type Rect,
} from './data.ts';
import {ACTIONS, GESTURES} from '../../../../shared/controls.ts';
import {hasTestMicrophoneProof, speechKey, type Event} from './timeline.ts';
import {material} from './material.ts';
import {looksLikeScreenClaim, readbackCard, type Readback} from './readback.ts';

const names = {up:'Swipe up', down:'Swipe down', tap:GESTURES.tap.name,
  double:GESTURES.double.name, hold:GESTURES.hold.name, voice:'Voice'} as const;
const noRelease = /\b(?:placeholder|samples?|simulated actions?|not live|todo|tbd)\b/i;
export const isStill = (p:string) => /\.(?:png|jpe?g)$/i.test(p);
export const toFrame = (ms:number) => Math.round(ms * fps / 1000);
const actionName = (label:string) => ACTIONS[label as keyof typeof ACTIONS]?.name ?? label;
const resultLabel = (label:string) => ({
  'pick this line':'Picks this sentence','pick sentence':'Picks this sentence','select sentence':'Picks this sentence',
  'send':'Sends it','send note':'Sends the note','post comment':'Posts the comment','approve plan':'Approves the plan',
  'go to live run':'Opens the live run','open live run':'Opens the live run',
  'next sentence':'Next sentence','previous sentence':'Previous sentence',
  'move the sentence cursor':'Next sentence','steer live':'Opens live steer','reply':'Starts the reply',
  'record change':'Starts recording','record':'Starts recording','resume':'Returns to the plan',
  'send change':'Sends the change','read revision':'Opens the revision','read result':'Opens the result','open section':'Opens this section',
} as Record<string,string>)[label.toLowerCase()]??label;

export type OriginalAnswer = {wordCount:number;sha256:string;previewPlan?:string[]; publicBody?:string};
const assert: (ok: unknown, message: string) => asserts ok = (ok,message) => {
  if (!ok) throw new Error(message);
};

export function checkPrefixWindow(id:string,spans:{fromMs:number;ms:number}[],throughMs?:number,confirmedThrough:'send-change'|'steer'='send-change'){
  if(throughMs===undefined)return;
  assert(Number.isInteger(throughMs)&&throughMs>0,'Invalid reviewed prefix checkpoint');
  const allowed=confirmedThrough==='steer'?['revision','approve','live','steer']:['small-screen','read','change'];
  assert(allowed.includes(id),`${id}: the reviewed prefix ends at ${confirmedThrough==='steer'?'Steer':'Change'}, not another action`);
  assert(spans.every(s=>s.fromMs+s.ms<=throughMs),`${id}: a prefix shot exceeds its reviewed checkpoint`);
}
export function elapsedLabel(ms:number):string {
  const s=Math.round(ms/1000);
  return s<60?`${s} s later`:`${Math.floor(s/60)}m${s%60?' '+s%60+'s':''} later`;
}

export function guidesFor(events:Event[], fromMs:number, ms:number, preview=false, voiceResult='Adds the note'): Guide[] {
  const eventsInCut = events.filter(e => e.t >= fromMs && e.t < fromMs+ms);
  return eventsInCut.filter(e => (e.kind === 'input' && e.gesture) || e.kind === 'voice').map(e => {
    const gesture = e.kind === 'voice' ? 'voice' : e.gesture!;
    const recorded = e.kind === 'voice' ? voiceResult : e.label!;
    const label = actionName(recorded);
    const result=gesture==='up'&&label.toLowerCase()==='move the sentence cursor'?'Previous sentence':
      /^find /i.test(label)&&(gesture==='up'||gesture==='down')?'Moves the selection':resultLabel(label);
    const atMs = e.t-fromMs;
    // First paint starts 200ms before input, peak is exactly on the input frame.
    // Adjacent gestures must have separate, readable windows; never choose a random one.
    const startMs = atMs - 200, stopMs = startMs + 1267;
    assert(preview || (startMs >= 0 && stopMs <= ms), 'Keep a full gesture guide window on both sides of the edit');
    assert(result.trim() && result.trim().split(/\s+/).length <= 4 &&
      result.length <= 23 && !noRelease.test(label+' '+result), 'Use a short, recorded action label for the gesture');
    return {gesture,label:names[gesture],result,atMs,startMs,stopMs};
  });
}

export function compileEdit(mode:FilmProps['mode'], manifest?:TakeManifest,
  takes:Record<string, RecordedTake>={}, audio:Record<string,VoiceFile>={}, click?:string, original?:OriginalAnswer, records:Record<string,Readback>={}): FilmProps {
  assert(mode==='preview' || (manifest && manifest.review?.releaseCode === true &&
    manifest.review.privacyAndClaimsReviewed === true), 'Final render is blocked: reviewed real takes and release-code evidence are required');
  if (mode==='final') assert(!noRelease.test(JSON.stringify(manifest)), 'Final take manifest contains an unapproved label');
  if(mode==='final') assert(original && manifest?.originalAnswer?.sha256===original.sha256 &&
    manifest.originalAnswer.threadId && original.wordCount>=50,'Verify the complete original T3 answer before final render');
  assert(manifest?.edition===undefined||manifest.edition==='judges','Unknown film edition');
  if(manifest?.edition==='judges'&&mode==='final')assert(manifest.connectionReview,'Judge edition needs independently reviewed real connection setup evidence');
  if (manifest?.replyReason) assert(manifest.replyReason.length<=68 && !/[\r\n]/.test(manifest.replyReason) &&
    manifest.replySpeech?.trim(), 'A changed reply needs both the exact new speech and its short reason');
  if (manifest?.replySpeech) assert(manifest.replyReason, 'A changed reply needs a matching reason');
  let startMs=0;
  const lastWindow = new Map<string, number>();
  const found = new Map<string, Event>();
  const recordedDelivery = new Map<string, Event>();
  let gmailSegmentSent:string|undefined;
  const captionMs = (c:string) => Math.ceil([...c].length/17*1000)+35;
  const beats:ResolvedBeat[] = storyFor(manifest?.edition).map((b) => {
    const override=manifest?.shots?.[b.id as ShotId];
    const seg=override?.source;
    const ms=override?.ms??b.ms;
    assert(Number.isInteger(ms) && ms>=2000,`${b.id}: needs a readable cut length`);
    const caption=override?.caption??b.caption;
    if (caption) assert([...caption].length<=70 && !/[\r\n]/.test(caption) && captionMs(caption)<=(b.id==='read'?Math.min(ms,6800):ms),`${b.id}: caption exceeds 17 characters/sec`);
    let beat:ResolvedBeat={...b,startMs,ms,caption,guides:[],voices:[],waits:[]};
    if (b.id==='reply-why' && manifest?.replyReason) beat.heading=manifest.replyReason;
    if (b.id==='long-plan') beat.wordCount=original?.wordCount;
    startMs+=ms;
    const speakLabel=b.id==='change'?'Adds the change':b.id==='steer'?'Adds an instruction':b.id==='reply'?'Adds the reply':b.id==='notion-action'?'Adds a comment':b.id==='gmail-action'?'Adds the fix':'Adds the note';
    const narrator=audio[b.id];
    if (narrator) beat.voices.push(narrator);
    else if (mode==='final' && b.narration) throw new Error(`${b.id}: missing narrator audio`);
    if (mode==='preview') {
      if (b.id==='long-plan') beat.previewPlan=original?.previewPlan;
      const native=nativePreview[b.id as ShotId];
      if (native) beat.capture={path:`preview-native/${native}.png`,width:576,height:288,type:'image',startMs:0};
      if (b.id==='read') {
        beat.autoRead=true;
        beat.capture!.pageStills=['08','09','10'].map((num,i)=>({atMs:i*6500,path:`preview-native/rehearsal/page-${num}.png`}));
        beat.readFocus={atMs:3500,untilMs:6100,rect:{x:16,y:96,w:435,h:28}};
      }
      beat.guides=guidesFor(previewEvents[b.id as ShotId]??[],0,ms,true,speakLabel);
      return beat;
    }
    if(b.view==='setup'){
      if(['setup-connect','setup-ready'].includes(b.id)){
        const take=seg&&takes[seg.take];
        assert(take&&take.surface==='connection'&&take.connectionStage===(b.id==='setup-connect'?'form':'inbox')&&
          seg&&Number.isInteger(seg.fromMs)&&seg.fromMs>=take.videoZeroMs&&!seg.spans,
          `${b.id}: use the exact captured connection state, not recreated UI`);
        const still=isStill(take.path);
        assert(still||seg.fromMs-take.videoZeroMs+ms<=take.durationMs+10,`${b.id}: setup runs beyond its real recording`);
        beat.capture={path:take.path,width:take.width,height:take.height,type:still?'image':'video',startMs:seg.fromMs-take.videoZeroMs};
        if(seg.focus){
          const r=seg.focus;assert([r.x,r.y,r.w,r.h].every(Number.isFinite)&&r.x>=0&&r.y>=0&&r.w>0&&r.h>0&&r.x+r.w<=take.width&&r.y+r.h<=take.height,
            'Setup focus must remain inside the actual captured state');
          beat.capture.focus=r;beat.capture.focusAfterMs=seg.focusAfterMs??500;
        }
        if(b.id==='setup-connect')assert(caption==='Code entry omitted for privacy. Public example shown.','Connection privacy cut must be explicit');
      }else assert(!seg,'Setup instruction typography must not pretend to be an account screen');
      return beat;
    }
    if (override?.proof) assert(b.view==='proof'&&['screen','readback'].includes(override.proof.kind),`${b.id}: invalid proof choice`);
    if(b.view==='proof'&&override?.proof?.kind==='readback'){
      assert(!seg,`${b.id}: choose either real screen footage or readback, not both`);
      const record=records[override.proof.record];
      const claim=manifest?.claims?.[b.evidence!];
      assert(record?.shot===b.evidence&&record.service===b.service&&claim?.resultId===record.resultId&&claim.visible.trim()&&
        record.text.includes(claim.visible),`${b.id}: missing or mismatched independent service readback and exact quote`);
      assert(!looksLikeScreenClaim([b.narration,caption,b.heading].filter(Boolean).join(' ')),
        `${b.id}: screen-recording language is not permitted over a readback card`);
      beat.proofDesign='readback';
      if(b.id==='long-plan') {
        assert(record.sourceSha256===original?.sha256&&original?.publicBody&&
          record.threadId===manifest?.originalAnswer?.threadId&&original.publicBody.includes(material.change.before),
          'Opening readback needs the full matching original answer and its exact recommendation');
        beat.readback=readbackCard(record,original.publicBody,true);
      } else {
        assert([...claim.visible].length<=Math.floor((ms-220)*17)&&claim.visible.length<=180,
          `${b.id}: pick a readable exact excerpt and label it as one`);
        if(b.id==='notion-before')assert(record.text.includes(material.notion.before),'Missing original Notion sentence');
        if(b.id==='gmail-before')assert(record.text.includes(material.gmail.before),'Missing original test email sentence');
        if(b.id==='gmail-after')assert(record.mode==='self-sent','Gmail readback needs the verified self-only test message');
        if(b.id==='notion-after')assert(record.mode==='block-comment','Notion readback needs the verified comment on the exact block');
        beat.readback=readbackCard(record,claim.visible);
      }
      found.set(b.evidence!,{t:0,kind:'result',resultId:record.resultId,text:record.text,
        mode:record.mode,threadId:record.threadId,runId:record.runId});
    } else if (b.view==='display'||b.view==='proof') {
      assert(seg,`${b.id}: final footage is missing`);
      const take=takes[seg.take];
      assert(take && Number.isInteger(seg.fromMs) && seg.fromMs>=take.videoZeroMs,`${b.id}: invalid take or start time`);
      const still=isStill(take.path);
      const sourceMs=seg.fromMs-take.videoZeroMs;
      const spans=seg.spans??[{fromMs:seg.fromMs,ms}];
        checkPrefixWindow(b.id,spans,take.reviewedPrefix?.throughMs,take.reviewedPrefix?.confirmedThrough);
      if(take.reviewedSegment){
        assert(b.id==='gmail-action'&&caption==='Voice correction · Send not shown.'&&
          spans.every(s=>s.fromMs>=take.reviewedSegment!.fromMs&&s.fromMs+s.ms<=take.reviewedSegment!.throughMs),
          'Gmail privacy segment is correction-only and must clearly disclose the unfilmed Send');
        gmailSegmentSent=take.reviewedSegment.sentResultId;
      }
      assert(spans.length>0 && spans[0].fromMs===seg.fromMs &&
        spans.reduce((sum,s)=>sum+s.ms,0)===ms &&
        (spans.length===1 || b.view==='display'), `${b.id}: invalid same-shot time cuts`);
      for(const [i,s] of spans.entries()){
        assert(Number.isInteger(s.fromMs) && Number.isInteger(s.ms) && s.ms>=1200 &&
          (i===0 || s.fromMs-spans[i-1].fromMs-spans[i-1].ms>=1000), `${b.id}: wait cuts need ordered source windows`);
        assert(still ? b.view==='proof' : s.fromMs-take.videoZeroMs+s.ms<=take.durationMs+10,
          `${b.id}: cut runs past source or freezes G2`);
      }
      assert(take.surface===(b.view==='display'?'g2-simulator':b.service),`${b.id}: incorrect capture surface`);
      beat.capture={path:take.path,width:take.width,height:take.height,type:still?'image':'video',startMs:sourceMs,cuts:spans.length===1?undefined:spans.map(s=>({startMs:s.fromMs-take.videoZeroMs,ms:s.ms})),focus:seg.focus,focusAfterMs:seg.focusAfterMs};
      if (seg.focus) {
        const f=seg.focus;
        assert([f.x,f.y,f.w,f.h].every(Number.isFinite) && f.x>=0 && f.y>=0 && f.w>0 && f.h>0 &&
          f.x+f.w<=take.width && f.y+f.h<=take.height,`${b.id}: focus must be inside the capture`);
      }
      if (b.view==='proof') {
        beat.proofDesign='screen';
        assert(seg.focus && (!seg.focusAfterMs || seg.focusAfterMs+1700<=ms),`${b.id}: select the original line visible in this proof shot`);
      }
      const autoAt:number[]=[];
      const events=take.events.filter(e=>spans.some(s=>e.t>=s.fromMs&&e.t<s.fromMs+s.ms));
      if (b.view==='display') {
        assert(take.width===576 && take.height===288 || take.width===1152 && take.height===576,
          `${b.id}: capture the G2 viewport only, at 1× or 2×`);
        let before=0;
        for(const [i,s] of spans.entries()){
          try {
            beat.guides.push(...guidesFor(take.events,s.fromMs,s.ms,false,speakLabel).map(g=>({
              ...g,atMs:g.atMs+before,startMs:g.startMs+before,stopMs:g.stopMs+before,
            })));
          } catch (e) {
            throw new Error(`${b.id}: ${e instanceof Error?e.message:'invalid input guide'}`);
          }
          for(const e of events.filter(e=>e.kind==='voice'&&e.t>=s.fromMs&&e.t<s.fromMs+s.ms)){
            const v=audio[e.audio!];
            assert(v && e.t-s.fromMs+v.ms<=s.ms,`${b.id}: the original transcribed audio must play without a time cut`);
            assert(hasTestMicrophoneProof(e.voiceProof),`${b.id}: missing evidence of the prepared clip through the test microphone and real speech-to-text`);
            beat.voices.push({...v,atMs:before+e.t-s.fromMs});
          }
          if(i>0){
            const end=spans[i-1].fromMs+spans[i-1].ms;
            assert(!take.events.some(e=>e.t>=end&&e.t<s.fromMs&&(e.kind==='input'||e.kind==='voice')),
              `${b.id}: a wait edit must not hide an interaction`);
            beat.waits.push({atMs:before,ms:Math.min(s.ms,2300),label:elapsedLabel(s.fromMs-end)});
          }
          for(const e of events)if(e.kind==='screen'&&e.mode==='auto'&&e.t>=s.fromMs&&e.t<s.fromMs+s.ms)autoAt.push(before+e.t-s.fromMs);
          before+=s.ms;
        }
        if (b.id==='reply') {
          const voice=events.find(e=>e.kind==='voice');
          const result=take.events.filter(e=>e.kind==='result'&&e.mode==='completed'&&e.text?.trim()&&voice&&e.t<voice.t).at(-1);
          assert(result?.runId,'REPLY needs a recorded completed result to read before speaking');
          if(result.t<spans[0].fromMs){
            // A later page of the same observed answer is valid reading footage.
            // Keep the real completion timestamp; never move it into the edit.
            const context=take.events.filter(e=>e.t>result.t&&e.t<spans[0].fromMs);
            assert(context.some(e=>e.kind==='screen'&&e.screen==='reader'&&['auto','paused'].includes(e.mode??''))&&
              !context.some(e=>e.kind==='input'||e.kind==='voice'||e.kind==='result'&&['original','revision','completed'].includes(e.mode??'')),
              'REPLY later-page footage must remain in the same observed completed answer with no intervening action');
          }
          found.set('run-completed-in-g2',result);
        }
        if (b.id==='read') {
          assert(ms>=30000 && !beat.guides.length && autoAt.length>=2,
            'READ needs at least 30 seconds at 1× with two automatic turns; put a real outline choice in the preceding Read beat');
          beat.autoRead=true;
          // First screen can be the outline. Labels follow observed transitions,
          // never a guessed page number, position, or footer layout.
          const previousScreen=take.events.filter(e=>e.kind==='screen'&&e.t<=seg.fromMs).at(-1);
          beat.autoReadAtMs=previousScreen?.mode==='auto'?0:autoAt[0];
          if(seg.focus){
            assert(Number.isInteger(seg.focusAfterMs) && Number.isInteger(seg.focusForMs) &&
              seg.focusAfterMs!>=1000 && seg.focusForMs!>=1500 && seg.focusAfterMs!+seg.focusForMs!<=ms,
              'READ focus mark must stay beside the selected phrase within the cut');
            beat.readFocus={atMs:seg.focusAfterMs!,untilMs:seg.focusAfterMs!+seg.focusForMs!,rect:{
              x:seg.focus.x*576/take.width,y:seg.focus.y*288/take.height,w:seg.focus.w*576/take.width,h:seg.focus.h*288/take.height,
            }};
          }
        }
        if(b.id==='reply'&&seg.focus){
          assert(Number.isInteger(seg.focusAfterMs)&&Number.isInteger(seg.focusForMs)&&
            seg.focusAfterMs!>=1000&&seg.focusForMs!>=1500&&seg.focusAfterMs!+seg.focusForMs!<=spans[0].ms,
            'REPLY focus must mark the actual result before the edit or reply controls');
          beat.readFocus={atMs:seg.focusAfterMs!,untilMs:seg.focusAfterMs!+seg.focusForMs!,rect:{
            x:seg.focus.x*576/take.width,y:seg.focus.y*288/take.height,w:seg.focus.w*576/take.width,h:seg.focus.h*288/take.height}};
        }
        if (['change','approve','steer','reply','notion-action','gmail-action'].includes(b.id)) {
          const actions=events.filter(e=>e.kind==='input');
          if (b.id==='steer'||b.id==='reply') {
            const opens=actions.some(e=>e.gesture==='tap'&&(b.id==='steer'?/steer/i:/reply/i).test(actionName(e.label!)));
            const line=events.find(e=>e.kind==='voice');
            // These flows may submit on silence. Accept the observed delivery
            // receipt, not a made-up Send tap, and match it to the proof clip.
            const e=take.events.find(e=>e.kind==='result' && line && e.t>line.t && e.t<line.t+60000 && e.resultId &&
              e.delivery===(b.id==='steer'?'steered':'started'));
            assert(opens && e?.resultId,`${b.id}: missing actual action or observed delivery receipt`);
            if(b.id==='steer') assert(e.runId,`${b.id}: missing run ID on the real steered result`);
            recordedDelivery.set(b.id,e);
          } else if(b.id==='gmail-action'&&take.reviewedSegment)assert(!actions.some(e=>/send|post/i.test(actionName(e.label!))),
            'Do not invent a native Send guide for the privacy-paused interval');
          else assert(actions.some(e=>b.id==='approve'?/approv/i.test(actionName(e.label!)):/send|post/i.test(actionName(e.label!))),
            `${b.id}: action must be in the real input log`);
          if (b.id!=='approve') {
            const expected=b.id==='change'?material.change.spoken:b.id==='steer'?material.steer.spoken:
              b.id==='reply'?(manifest?.replySpeech??material.reply.spoken):b.id==='notion-action'?material.notion.spoken:material.gmail.spoken;
            assert(events.some(e=>e.kind==='voice'&&e.text&&speechKey(e.text)===speechKey(expected)),
              `${b.id}: action needs the exact recorded line and verified transcript`);
          }
          if (b.id==='change') assert(actions.some(e=>/line|sentence|pick|select/i.test(actionName(e.label!)) && e.gesture==='tap'),
            'CHANGE needs the tap that picks the exact sentence');
        }
        const previous=lastWindow.get(take.timeline);
        assert(previous===undefined || seg.fromMs>=previous,`${b.id}: display takes must run forward, without replaying inputs`);
        if (previous!==undefined && seg.fromMs-previous>=1000 && !override?.wait) {
          beat.waits.push({atMs:0,ms:Math.min(ms,2200),label:elapsedLabel(seg.fromMs-previous)});
        }
        lastWindow.set(take.timeline,spans.at(-1)!.fromMs+spans.at(-1)!.ms);
      }
      if (b.evidence) {
        const claim=manifest?.claims?.[b.evidence];
        assert(claim?.take===seg.take && claim.visible?.trim() && claim.resultId,`${b.id}: missing reviewed proof reference`);
        const proof=events.find(e=>e.kind==='result' && e.resultId===claim.resultId);
        assert(proof && proof.text && proof.text.includes(claim.visible) && !noRelease.test(proof.text),
          `${b.id}: result log and actual visible quote must match inside the proof cut`);
        found.set(b.evidence,proof);
        beat.proofVisibleAtMs=proof.t-seg.fromMs;
        if (b.id==='long-plan') assert(proof.threadId===manifest?.originalAnswer?.threadId &&
          proof.text.includes(material.change.before),'Opening proof must show the matching original plan and its exact recommendation');
        if(b.id==='notion-before') assert(proof.text.includes(material.notion.before),'Missing original Notion sentence');
        if(b.id==='gmail-before') assert(proof.text.includes(material.gmail.before),'Missing original test email sentence');
        if(b.id==='gmail-after') assert(proof.mode==='self-sent','The Sent proof needs the verified self-only test message');
        if(b.id==='notion-after') assert(proof.mode==='block-comment','The Notion proof needs the verified comment on the exact block');
      }
    } else assert(!seg,`${b.id}: unexpected capture on a title card`);
    if (override?.wait) {
      const w=override.wait;
      let elapsed:number;
      if ('take' in w) {
        const t=takes[w.take];
        assert(t?.events.some(e=>e.t===w.fromMs) && t.events.some(e=>e.t===w.toMs),
          `${b.id}: time cut must come from real recorder timestamps`);
        elapsed=w.toMs-w.fromMs;
      } else {
        const wall=(point:typeof w.from) => {
          const t=takes[point.take];
          if(!t&&records[point.take]&&point.atMs===0)return records[point.take].readAtUnixMs;
          assert(Number.isInteger(t?.startedAtUnixMs) && t.events.some(e=>e.t===point.atMs),
            `${b.id}: cross-take time cut needs an observed event on the shared Mac clock`);
          return t.startedAtUnixMs!+point.atMs;
        };
        elapsed=wall(w.to)-wall(w.from);
      }
      assert(elapsed>=1000,`${b.id}: time cut must advance at least one second`);
      beat.waits.push({atMs:0,ms:Math.min(ms,2300),label:elapsedLabel(elapsed)});
    }
    return beat;
  });
  let endReceipt:string|undefined;
  if(mode==='final') {
    const start=found.get('run-started')!;
    const steer=found.get('same-run-steer')!;
    const appSteer=recordedDelivery.get('steer');
    assert(start.runId && start.mode==='active' && steer.mode==='steered' && start.runId===steer.runId &&
      appSteer?.delivery==='steered' && appSteer.runId===start.runId && found.get('run-completed-in-g2')?.runId===start.runId,
      'Steer proof needs the server result steered and the same running T3 run ID in all receipts');
    assert(appSteer.resultId===steer.resultId &&
      recordedDelivery.get('reply')?.resultId===found.get('reply-received')?.resultId,
      'The displayed T3 proof must match the results observed during the G2 take');
    assert(start.threadId && ['original-plan','change-received','revised-plan','same-run-steer','reply-received']
      .every(key=>found.get(key)?.threadId===start.threadId), 'All T3 receipts must identify the same release thread');
    assert(found.get('original-plan')?.text!==found.get('revised-plan')?.text,'The revised plan must actually change');
    assert(manifest?.claims['gmail-before']?.visible!==manifest?.claims['gmail-sent']?.visible,
      'Gmail needs the original and changed sentence as different exact quotes');
    if(gmailSegmentSent)assert(manifest?.shots['gmail-after']?.proof?.kind==='readback'&&
      found.get('gmail-sent')?.resultId===gmailSegmentSent&&found.get('gmail-sent')?.mode==='self-sent',
      'Correction-only Gmail footage needs the exact independently verified Sent item from its source');
    if(manifest?.edition==='judges')assert(found.get('run-completed-in-g2')?.text?.includes('reads the manifest inside the finished file')&&
      found.get('run-completed-in-g2')?.text?.includes('it failed and named both bad addresses'),
      'Package-check outcome needs the actual completed output, not an inferred success');
    endReceipt=manifest?.edition==='judges'?'Package check implemented and checked · Notion comment posted · Test email sent to myself':
      'T3 run started and steered · Notion comment posted · Test email sent to myself';
  }
  const result:FilmProps={mode,beats,durationMs:startMs,endReceipt,click,...(manifest?.edition?{edition:manifest.edition}:{}),...(mode==='final'?{checked:true,voiceDisclosure:requiredDisclosure}:{})};
  checkLayout(result);
  return result;
}

export function checkLayout(film:FilmProps) {
  assert(film.mode==='preview'&&film.opticsQA&&film.durationMs===20000 || film.durationMs<180000 && film.durationMs>=160000,'Film must be 2:40 or longer and strictly under 3:00');
  if(film.mode==='final'){
    const close=film.beats.find(b=>b.id==='close');
    assert(!film.opticsQA&&film.beats.filter(b=>b.view==='display').every(b=>b.capture?.path.startsWith('live-take/')&&!b.capture.pageStills),
      'Final export cannot use native sample frames or rehearsal media');
    assert(film.beats.filter(b=>b.view==='proof').length===story.filter(b=>b.view==='proof').length &&
      film.beats.filter(b=>b.view==='proof').every(b=>b.proofDesign==='readback'?!!b.readback&&!b.capture:b.proofDesign==='screen'&&!!b.capture&&!b.readback),
      'Final export needs either real screen footage or a verified service readback for every proof shot');
    assert(film.voiceDisclosure===requiredDisclosure && close &&
      close.ms-disclosureStartMs>=Math.ceil([...requiredDisclosure].length/17*1000),
      'Final end card must show the full test-microphone disclosure at a readable speed');
  }
  const collision=(a:Rect,b:Rect)=>a.x<b.x+b.w&&a.x+a.w>b.x&&a.y<b.y+b.h&&a.y+a.h>b.y;
  const groups=[['head','hud','guide','focusNote','chapters','cap','wait'],['head','proof','chapters','cap','wait'],
    ['readHead','readHud','readChapters','readMode','readCap'],['disclosure','cap'],['head','answer','proofFact','chapters','cap'],['head','proof','chapters','cap']];
  for(const group of groups) for(const [i,name] of group.entries()) {
    const a=boxes[name as keyof typeof boxes];
    assert(a.x>=0 && a.y>=0 && a.x+a.w<=1920 && a.y+a.h<=1080,`${name} is off-canvas`);
    for(const next of group.slice(i+1)) {
      // Wait and chapters share a vertical band but not a horizontal one.
      const b=boxes[next as keyof typeof boxes];
      assert(!collision(a,b),`${name} overlaps ${next}`);
    }
  }
  for(const b of film.beats) {
    const voices=[...b.voices].sort((a,c)=>a.atMs-c.atMs);
    for(const [i,v] of voices.entries()) {
      assert(v.atMs>=0 && v.ms>0 && v.atMs+v.ms<=b.ms,`${b.id}: voice runs outside the beat`);
      assert(i===0 || v.atMs>=voices[i-1].atMs+voices[i-1].ms+100,`${b.id}: overlapping voices`);
    }
    if(film.mode==='final'&&b.id==='read'){
      const edges=[0,...voices.flatMap(v=>[v.atMs,v.atMs+v.ms]),b.ms];
      const quiet=edges.filter((_,i)=>i%2===0).map((v,i)=>edges[i*2+1]-v);
      assert(Math.max(...quiet)>=30000,'READ needs at least 30 continuous seconds of quiet native reading');
    }
    for(const [i,g] of b.guides.entries()) {
      assert(toFrame(g.stopMs)-toFrame(g.startMs)>=36 && g.startMs>=0 && g.stopMs<=b.ms,
        `${b.id}: cue needs at least 1.2 seconds`);
      assert(i===0 || toFrame(g.startMs)>=toFrame(b.guides[i-1].stopMs),`${b.id}: gesture guides overlap`);
      assert(b.caption?.trim().toLowerCase()!==`${g.label} → ${g.result}`.toLowerCase(),`${b.id}: caption repeats the guide`);
    }
  }
}
