// All recorder-specific field names and offsets belong here.
export type Gesture = 'up' | 'down' | 'tap' | 'double' | 'hold';
export type Event = {
  t: number;
  kind: 'input' | 'screen' | 'result' | 'voice' | 'wait';
  gesture?: Gesture;
  label?: string;
  screen?: string;
  text?: string;
  resultId?: string;
  mode?: string;
  delivery?: string;
  audio?: string;
  runId?: string;
  threadId?: string;
  voiceProof?: TestMicrophoneProof;
  clipSha256?:string;
};

export type TestMicrophoneProof = {
  source:'prepared-clip'; route:'test-microphone'; engine:string;
  audioFrames:number; speechFrames:number; stoppedAfterSilence:boolean;
  audioUploadStatus:number; scopeVerified:boolean;
};
export function hasTestMicrophoneProof(proof:TestMicrophoneProof|undefined):boolean {
  return proof?.source==='prepared-clip' && proof.route==='test-microphone' &&
    typeof proof.engine==='string' && !!proof.engine.trim() &&
    Number.isInteger(proof.audioFrames) && Number.isInteger(proof.speechFrames) &&
    proof.audioFrames>proof.speechFrames && proof.speechFrames>0 && proof.stoppedAfterSilence===true && proof.audioUploadStatus===200 && proof.scopeVerified===true;
}
export function adaptTimeline(raw: unknown): Event[] {
  if (!raw || typeof raw !== 'object' || !('clock' in raw) || raw.clock !== 'ms' ||
      !('events' in raw) || !Array.isArray(raw.events)) throw new Error('Recorder timeline must declare clock: ms and an events array');
  return raw.events.map((e: Event, i: number, all: Event[]) => {
    if (!e || !Number.isInteger(e.t) || e.t < 0 || (i && e.t < all[i-1].t) ||
        !['input','screen','result','voice','wait'].includes(e.kind)) throw new Error(`Invalid recorder event #${i}`);
    for (const key of ['label','screen','text','resultId','mode','audio','runId','threadId','delivery','clipSha256'] as const) {
      if (e[key] !== undefined && typeof e[key] !== 'string') throw new Error(`Invalid ${key} in recorder event #${i}`);
    }
    if (e.kind === 'input' && (!e.gesture || !['up','down','tap','double','hold'].includes(e.gesture) || !e.label?.trim())) {
      throw new Error(`Input #${i} needs a supported gesture and actual action label`);
    }
    if (e.kind === 'voice' && (!e.audio || !e.text?.trim())) throw new Error(`Voice #${i} needs the exact audio file and transcript`);
    return e;
  });
}

// The recorder's v1 format keeps a monotonic elapsed clock and separate frame
// timestamps. Normalize both without using wall-clock time or assuming 12 fps.
type RawMark = {
  elapsed_ms:number; type:string; gesture?:string; label?:string; guideLabel?:string;
  screen?:string; mode?:string; text?:string; transcript?:string; spokenWords?:string;
  clip?:string; source?:string; audioRoute?:string; clipSha256?:string;
  sdk?:{audioFrames?:number;speechFrames?:number;stoppedAfterSilence?:boolean;testMicrophone?:boolean;scopeVerified?:boolean}; observed?:boolean; resultId?:string; runId?:string; threadId?:string;
  server?:{id?:string; mode?:string; runId?:string; engine?:string; audioUploadStatus?:number};
};
type RawFrame = {elapsed_ms:number; file:string};
type RecorderV1 = {clock:string; version:number; result:string; chapter:string; environment?:string; events:RawMark[]; frames:RawFrame[]};

export function adaptRecorderV1(value:unknown, audioPath:(path:string)=>string, options?:{rehearsalPreview:true}){
  const raw=value as Partial<RecorderV1>|null;
  if (raw?.version!==1 || !raw.clock?.includes('elapsed_ms') ||
    raw.result!=='passed' || !Array.isArray(raw.events) || !Array.isArray(raw.frames) ||
    !raw.chapter || ((/rehearsal|fixture|dry-run/i.test(raw.chapter)||raw.environment&&raw.environment!=='live production')&&!options?.rehearsalPreview)) throw new Error('Need a completed, non-rehearsal v1 recorder take');
  const frames=raw.frames.map((f,i,items)=>{
    if (!Number.isInteger(f.elapsed_ms)||f.elapsed_ms<0 || !/^frames\/[0-9]+\.png$/.test(f.file) ||
      (i && f.elapsed_ms<=items[i-1].elapsed_ms)) throw new Error(`Invalid recorder frame #${i}`);
    return {t:f.elapsed_ms,file:f.file};
  });
  if(frames.length<2)throw new Error('Recorder take has too few frames');
  const ring:Record<string,Gesture>={tap:'tap',hold:'hold','double-tap':'double',
    'swipe-up':'up','swipe-down':'down',up:'up',down:'down',double:'double'};

  const events:Event[]=[];
  for(const [i,m] of raw.events.entries()){
    const e={t:m.elapsed_ms,screen:m.screen};
    if(m.type==='input'&&m.gesture==='voice'){
      const later=raw.events.slice(i+1);
      const nextVoice=later.findIndex(r=>r.type==='input'&&r.gesture==='voice');
      const beforeNext=nextVoice<0?later:later.slice(0,nextVoice);
      const ci=beforeNext.findIndex(r=>r.type==='result'&&r.label===m.label&&r.server?.mode==='transcribed');
      const confirmation=beforeNext[ci];
      // The pinned sentence flow verifies the saved transcript separately,
      // after the production speech-to-text receipt and before the next clip.
      const verified=confirmation?.transcript??(confirmation?.server?.id
        ? beforeNext.slice(ci+1).find(r=>r.type==='result'&&r.server?.mode==='anchored'&&
          r.threadId===confirmation.server?.id)?.transcript:undefined);
      if(!m.clip || !/^voice\/[a-zA-Z0-9_-]+\.wav$/.test(m.clip) || !m.spokenWords?.trim() ||
        !confirmation || !verified || speechKey(verified)!==speechKey(m.spokenWords)) {
        throw new Error('Missing matching speech-to-text result for the prepared recorder clip');
      }
      const route=m.audioRoute==='test-microphone' || /\btest[ -]microphone\b/i.test(m.source??'') || confirmation.sdk?.testMicrophone===true;
      const proof:TestMicrophoneProof={
        source:'prepared-clip',route:'test-microphone',engine:confirmation.server?.engine??'',
        audioFrames:confirmation.sdk?.audioFrames??0,speechFrames:confirmation.sdk?.speechFrames??0,
        stoppedAfterSilence:confirmation.sdk?.stoppedAfterSilence===true,
        audioUploadStatus:confirmation.server?.audioUploadStatus??0,scopeVerified:confirmation.sdk?.scopeVerified===true,
      };
      if(!route || !hasTestMicrophoneProof(proof)) {
        throw new Error('Voice disclosure needs the test-microphone SDK events and verified speech-to-text result');
      }
      events.push({...e,kind:'voice',audio:audioPath(m.clip),text:verified,voiceProof:proof,clipSha256:m.clipSha256});
    }else if(m.type==='input'){
      events.push({...e,kind:'input',gesture:ring[m.gesture??''],label:m.guideLabel??m.label});
    }else if(m.type==='screen'||m.type==='wait'||m.type==='result'){
      events.push({...e,kind:m.type,mode:m.mode??m.server?.mode,text:m.text??m.transcript,
        resultId:m.resultId,delivery:m.server?.mode,threadId:m.threadId??m.server?.id,runId:m.runId??m.server?.runId});
    }
  }
  // Recorder callbacks may finish out of order: a gesture's observed-result
  // callback can arrive after the microphone's actual onset. The monotonic
  // elapsed timestamps, not callback arrival order, are the source clock.
  // Stable sorting changes no event timestamp, pairing, or audio offset.
  events.sort((a,b)=>a.t-b.t);
  return {frames,timeline:{clock:'ms' as const,events:adaptTimeline({clock:'ms',events})}};
}

export const speechKey=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}]/gu,'').replace(/\s+/g,' ').trim();

// proof-pack metadata uses the Mac's wall clock. In a continuous clip,
// unix_ms on an evidence row is the moment its result is visible, not merely
// the time the API said it had accepted an action.
export function adaptProofClock(raw:unknown, origin:number, durationMs:number, still=false) {
  if (!raw || typeof raw!=='object' || !('events' in raw) || !Array.isArray(raw.events) ||
    !Number.isInteger(origin) || origin<0) throw new Error('Proof needs reviewed, aligned receipt events');
  const events = raw.events.map(e=>{
    if (!e || e.kind!=='result' || !Number.isInteger(e.unix_ms) || !e.resultId || !e.text ||
      (still ? e.unix_ms!==origin : e.unix_ms<origin || e.unix_ms-origin>=durationMs)) {
      throw new Error('Proof receipt must name the exact result visible within this recording');
    }
    return {t:e.unix_ms-origin,kind:'result',resultId:e.resultId,text:e.text,
      threadId:e.threadId,runId:e.runId,mode:e.mode};
  });
  if(!events.length)throw new Error('Proof recording has no matched results');
  events.sort((a,b)=>a.t-b.t);
  return {clock:'ms' as const,events:adaptTimeline({clock:'ms',events})};
}
