// Fresh service reads only. No Pinpoint send/relay response is a readback.
export type ProofService = 't3'|'notion'|'gmail';
export type Readback = {
  version:1; kind:'readback'; service:ProofService; shot:string;
  readAtUnixMs:number; actionAtUnixMs?:number; resultId:string; text:string;
  threadId?:string; runId?:string; mode?:string; sourceSha256?:string; excerpt?:boolean;
  evidence:{independent:true; verified:true; method:string};
};
export type ReadbackCard = {text:string; time:string; fact:string; excerpt?:boolean; fullAnswer?:boolean};

const channels:Record<string,ProofService>={
  'original-plan':'t3','change-received':'t3','revised-plan':'t3','run-started':'t3','same-run-steer':'t3','reply-received':'t3',
  'notion-before':'notion','notion-comment':'notion','gmail-before':'gmail','gmail-sent':'gmail',
};
const before=new Set(['original-plan','notion-before','gmail-before']);
const methods:Record<string,readonly string[]>={
  'original-plan':['t3.thread-read'],'change-received':['t3.thread-read'],'revised-plan':['t3.thread-read'],
  'run-started':['t3.thread-read'],'same-run-steer':['t3.thread-read'],'reply-received':['t3.thread-read'],
  'notion-before':['notion.block-get'],'notion-comment':['notion.block-comments-list'],
  'gmail-before':['gmail.draft-get'],'gmail-sent':['gmail.sent-message-get'],
};
const facts:Record<string,string>={
  'original-plan':'Links and internal addresses hidden.',
  'change-received':'Received in the original thread.',
  'revised-plan':'A new answer in the original thread.',
  'run-started':'The approved run was active.',
  'same-run-steer':'Same run as the approval.',
  'reply-received':'The reply is in the original thread.',
  'notion-before':'The original line in the prepared release note.',
  'notion-comment':'On this exact paragraph.',
  'gmail-before':'The original line in the test draft.',
  'gmail-sent':'In Sent · test email to my own inbox.',
};

const recorderAliases:Record<string,string>={
  'original-answer':'original-plan','revision':'revised-plan','approved-run':'run-started',
  'notion-block-comment':'notion-comment',
};
type RecorderRead = {
  version:1; kind:'result'; service:ProofService; shot:string; mode?:string; text:string;
  unix_ms:number; actionUnixMs?:number; readBackUnixMs:number;
  resultId:string; threadId?:string; runId?:string; sourceSha256?:string; excerpt?:boolean;
  verified?:boolean; method?:string; evidenceCheck?:Record<string,unknown>;
  inSent?:boolean; selfOnly?:boolean;
};
function fromRecorder(r:RecorderRead): Readback {
  const shot=recorderAliases[r.shot]??r.shot;
  const check=r.evidenceCheck;
  const exact=r.service==='t3'?check?.exactMessage===true&&check?.recordedRun===true:
    shot==='notion-comment'?check?.exactBlockParent===true&&check?.exactParagraphRead===true&&check?.oneNewComment===true:
    shot==='gmail-sent'?r.selfOnly===true&&r.inSent===true&&check?.directByMessageId===true&&check?.exactChangedSentence===true&&
      check?.selfOnly===true&&check?.inSent===true:
    shot==='notion-before'?check?.exactBlockParent===true&&check?.exactPreparedSentence===true:
    shot==='gmail-before'?check?.exactDraftIdentity===true&&check?.exactPreparedSentence===true&&
      check?.selfOnly===true&&check?.inSent===false:false;
  if(r.method!=='independent provider read'||r.verified!==true||!exact||
    (shot==='same-run-steer'&&(r.mode!=='steered'||check?.sameRunAsApproval!==true||check?.providerSteerEffectCompleted!==true))) {
    throw new Error('Recorder readback is missing the independent provider check for this exact proof');
  }
  return {version:r.version,kind:'readback',service:r.service,shot,
    readAtUnixMs:r.readBackUnixMs,actionAtUnixMs:r.actionUnixMs??r.unix_ms,resultId:r.resultId,text:r.text,
    threadId:r.threadId,runId:r.runId,mode:r.mode,sourceSha256:r.sourceSha256,excerpt:r.excerpt,
    evidence:{independent:true,verified:true,method:methods[shot]?.[0]??''}};
}

export function parseReadback(raw:unknown): Readback {
  const input=raw as Readback|RecorderRead|undefined;
  const r=input?.kind==='result'?fromRecorder(input):input;
  if(!r || r.version!==1 || r.kind!=='readback' || !Object.hasOwn(channels,r.shot) ||
    r.service!==channels[r.shot] || !methods[r.shot].includes(r.evidence?.method) ||
    r.evidence?.independent!==true || r.evidence.verified!==true) {
    throw new Error('Readback needs a fresh independent service read of the exact claim, not a send response');
  }
  if(!Number.isSafeInteger(r.readAtUnixMs)||r.readAtUnixMs<1_000_000_000_000||r.readAtUnixMs>8.64e15||
    (!before.has(r.shot)&&(!Number.isSafeInteger(r.actionAtUnixMs)||r.actionAtUnixMs!<1_000_000_000_000||r.readAtUnixMs<r.actionAtUnixMs!))||
    typeof r.resultId!=='string'||!r.resultId.trim()||typeof r.text!=='string'||!r.text.trim()){
    throw new Error('Readback needs the exact text, result ID, and fresh service time after the observed action');
  }
  if(r.service==='t3'&&(!r.threadId || (['run-started','same-run-steer'].includes(r.shot)&&!r.runId))) {
    throw new Error('T3 readback must name the thread and, where required, its actual run');
  }
  return {
    version:1,kind:'readback',service:r.service,shot:r.shot,readAtUnixMs:r.readAtUnixMs,
    actionAtUnixMs:r.actionAtUnixMs,resultId:r.resultId,text:r.text,threadId:r.threadId,runId:r.runId,
    mode:r.mode,sourceSha256:r.sourceSha256,excerpt:r.excerpt,
    evidence:{independent:true,verified:true,method:r.evidence.method},
  };
}

export function readbackCard(record:Readback, text:string, fullAnswer=false): ReadbackCard {
  return {text,time:new Date(record.readAtUnixMs).toISOString().slice(11,19)+' UTC',
    fact:facts[record.shot],fullAnswer,excerpt:!fullAnswer&&(record.excerpt===true||text!==record.text)};
}

// Preserve visible source prose. Markdown markup and private link destinations
// are not body text; addresses/paths used as navigation are hidden, not replaced.
export function publicAnswerBody(raw:string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g,'$1')
    .replace(/`(?:https?:\/\/|~\/|\/(?:Users|home|private|tmp|var)\/|(?:\d{1,3}\.){3}\d{1,3})[^`]*`/gi,'…')
    .replace(/https?:\/\/[^\s<>]+/gi,'…')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g,'…')
    .replace(/^\s*#{1,6}\s+/gm,'')
    .replace(/\*\*/g,'').replace(/`/g,'')
    .replace(/ {2,}/g,' ').trim();
}

export const looksLikeScreenClaim = (phrase:string) =>
  /\b(?:screen(?:shot| recording)?|footage|on screen|here it is in|live in|watch (?:the|it|me))\b/i.test(phrase);

export const fixtureProof:Record<string,{text:string;fact:string}>={
  'steer-proof':{text:'When the check fails, say which address needs to change.',fact:'Same run as the approval.'},
  'notion-after':{text:'This review checks English only.',fact:'On this exact paragraph.'},
  'gmail-after':{text:'Install the beta using the QR code.',fact:'In Sent · test email to my own inbox.'},
};
