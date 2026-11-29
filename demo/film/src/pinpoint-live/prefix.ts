// Node-only import validation. A reviewed prefix is not a successful whole take.
import {createHash} from 'node:crypto';
import {adaptRecorderV1} from './timeline.ts';
import {parseReadback} from './readback.ts';

const fail=(ok:unknown,message:string)=>{if(!ok)throw new Error(message);};
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const ref=(id:unknown)=>typeof id==='string'&&id?
  (/^[a-f0-9]{16}$/.test(id)?id:digest(id).slice(0,16)):undefined;
const knownFailure='no exact privacy-safe excerpt matched the read-back requirement';
const resultTimeout='expected display text missing: New reply';
const sha=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);

export type PrefixReview={
  version:1;kind:'reviewed-production-prefix';throughMs:number;
  rawTimelineSha256:string;rawAssetsSha256:string;independentChangeReceiptSha256?:string;
  independentSteerReceiptSha256?:string;independentApprovalReceiptSha256?:string;
  releaseVerificationSha256:string;releaseCommit:string;
  failure:'revision-excerpt-selection'|'result-wait-timeout';privacyAndClaimsReviewed:true;
};

export function reviewedProductionPrefix(input:{
  rawBytes:string;assetBytes:string;receiptBytes:string;approvalBytes?:string;releaseBytes:string;review:unknown;
},audioPath:(path:string)=>string){
  const review=input.review as Partial<PrefixReview>;
  fail(review?.version===1&&review.kind==='reviewed-production-prefix'&&
    ['revision-excerpt-selection','result-wait-timeout'].includes(review.failure??'')&&review.privacyAndClaimsReviewed===true,
    'Prefix needs its explicit bounded privacy and claim review');
  for(const [key,bytes]of [
    ['rawTimelineSha256',input.rawBytes],['rawAssetsSha256',input.assetBytes],
    [review.failure==='result-wait-timeout'?'independentSteerReceiptSha256':'independentChangeReceiptSha256',input.receiptBytes],
    ['releaseVerificationSha256',input.releaseBytes],
  ]as const)fail(sha(review[key])&&review[key]===digest(bytes),`Prefix review hash changed: ${key}`);
  if(review.failure==='result-wait-timeout')fail(input.approvalBytes&&sha(review.independentApprovalReceiptSha256)&&
    review.independentApprovalReceiptSha256===digest(input.approvalBytes),'Prefix review hash changed: independentApprovalReceiptSha256');
  fail(typeof review.releaseCommit==='string'&&/^[a-f0-9]{40}$/.test(review.releaseCommit),'Prefix needs the exact released commit');
  const raw=JSON.parse(input.rawBytes),assets=JSON.parse(input.assetBytes),release=JSON.parse(input.releaseBytes);
  fail(raw.version===1&&raw.result==='failed'&&raw.chapter==='t3'&&raw.productionEligible===true&&
    raw.environment==='live production'&&raw.clock?.includes('elapsed_ms')&&
    Number.isInteger(raw.startedAtUnixMs)&&Array.isArray(raw.events)&&Array.isArray(raw.frames),
    'Only the exact interrupted production T3 take can supply this prefix');
  const steering=review.failure==='result-wait-timeout';
  const confirmedThrough=steering?'steer':'send-change';
  const checkpoints=raw.events.filter((e:any)=>e.type==='step'&&e.step===confirmedThrough&&e.state==='confirmed');
  fail(checkpoints.length===1&&Number.isInteger(review.throughMs)&&review.throughMs===checkpoints[0].elapsed_ms,
    `Prefix must end exactly at the confirmed ${steering?'Steer':'first Change'} checkpoint`);
  const through=review.throughMs!;
  const stopped=raw.events.filter((e:any)=>e.type==='stopped');
  fail(stopped.length===1&&stopped[0].reason===(steering?resultTimeout:knownFailure)&&
    stopped[0].elapsed_ms>=through+(steering?240000:1)&&
    raw.events.some((e:any)=>e.type==='step'&&e.step===(steering?'read-result':'read-revision')&&
      e.state==='stopped'&&e.elapsed_ms>through),
    `A generic failed take is not a reviewed ${steering?'Steer timeout':'Change'} prefix`);
  fail(!raw.events.some((e:any)=>(e.type==='input'&&e.elapsed_ms>through)||
    (e.type==='step'&&e.state==='start'&&(steering?/^(?:reply|send-change)$/:/^(?:approve|steer|reply|live)$/).test(e.step??''))),
    'Reconcile all later actions before using a bounded prefix');
  fail(assets.readerBuild===true&&assets.source==='https://pinpoint.qolso.com/app/'&&
    sha(assets.operatorScriptSha256)&&sha(assets.originalHtmlSha256)&&Array.isArray(assets.assets)&&
    assets.assets.length>=2&&assets.assets.every((a:any)=>typeof a.path==='string'&&
      /^\/app\/assets\/[a-zA-Z0-9_.-]+\.(?:m?js|css)$/.test(a.path)&&sha(a.sha256)),
    'Prefix app assets are not the reviewed production app');
  const assetHashes=assets.assets.map((a:any)=>a.sha256).sort().join(',');
  fail(release.result==='passed'&&release.releaseCommit===review.releaseCommit&&release.assetHashes===assetHashes&&
    raw.events.some((e:any)=>e.label==='Desk listener verified locally with lsof'&&
      e.deskCommit===review.releaseCommit&&e.binding==='127.0.0.1 only (lsof)'),
    'Prefix release and deployed asset verification do not match');
  const receiptRaw=JSON.parse(input.receiptBytes),receipt=parseReadback(receiptRaw);
  fail(receipt.service==='t3'&&receipt.shot===(steering?'same-run-steer':'change-received')&&receipt.mode===(steering?'steered':'started')&&
    receipt.threadId===ref(raw.threadId)&&receipt.runId&&receipt.resultId,
    `Prefix needs the independently read ${steering?'Steer':'first Change'} in this same T3 thread`);
  const delivery=raw.events.find((e:any)=>e.type==='result'&&e.elapsed_ms<=through&&e.mode==='active'&&
    e.server?.mode===(steering?'steered':'started')&&ref(e.resultId)===receipt.resultId&&ref(e.threadId)===receipt.threadId&&
    ref(e.runId)===receipt.runId);
  const send=raw.events.find((e:any)=>e.type==='input'&&e.gesture==='tap'&&
    (steering?/steer live/i:/send change/i).test(e.guideLabel??e.label??'')&&e.elapsed_ms<through);
  fail(delivery&&send&&receipt.readAtUnixMs>=raw.startedAtUnixMs+send.elapsed_ms&&
    receipt.readAtUnixMs<=raw.startedAtUnixMs+through+1500,
    'Prefix receipt does not match the observed send and capture clock');
  let approval:ReturnType<typeof parseReadback>|undefined;
  if(steering){
    const approvalRaw=JSON.parse(input.approvalBytes!);
    const approved=parseReadback(approvalRaw);approval=approved;
    fail(receiptRaw.kind==='result'&&receiptRaw.evidenceCheck?.sameRunAsApproval===true&&
      receiptRaw.evidenceCheck?.providerSteerEffectCompleted===true&&approvalRaw.kind==='result'&&
      approved.service==='t3'&&approved.shot==='run-started'&&approved.mode==='active'&&
      approved.threadId===receipt.threadId&&approved.runId===receipt.runId&&
      approvalRaw.run?.status==='running'&&receiptRaw.run?.status==='running',
      'Steer prefix needs independently verified provider effect on the same approved running run');
    const approveMarks=raw.events.filter((e:any)=>e.type==='step'&&e.step==='approve'&&e.state==='confirmed');
    const starts=(step:string)=>raw.events.filter((e:any)=>e.type==='step'&&e.step===step&&e.state==='start');
    const approveSend=raw.events.filter((e:any)=>e.type==='input'&&e.gesture==='tap'&&/approve plan/i.test(e.guideLabel??e.label??''));
    fail(approveMarks.length===1&&approveMarks[0].elapsed_ms<send.elapsed_ms&&
      ref(approveMarks[0].runId)===receipt.runId&&ref(checkpoints[0].runId)===receipt.runId&&
      starts('approve').length===1&&starts('steer').length===1&&starts('read-result').length===1&&
      starts('read-result')[0].elapsed_ms>=through&&approveSend.length===1&&approveSend[0].elapsed_ms<approveMarks[0].elapsed_ms&&
      raw.events.filter((e:any)=>e.type==='input'&&e.gesture==='voice').length===1&&
      raw.events.filter((e:any)=>e.type==='input'&&e.gesture==='tap'&&/steer live/i.test(e.guideLabel??e.label??'')).length===1,
      'Steer prefix cannot contain retries, an extra action or a different approved run');
    fail(raw.events.some((e:any)=>e.type==='result'&&e.elapsed_ms<=approveMarks[0].elapsed_ms&&e.mode==='active'&&
      e.server?.mode==='started'&&ref(e.resultId)===approved.resultId&&ref(e.threadId)===approved.threadId&&ref(e.runId)===approved.runId)&&
      approved.readAtUnixMs>=raw.startedAtUnixMs+approveSend[0].elapsed_ms&&
      approved.readAtUnixMs<=raw.startedAtUnixMs+approveMarks[0].elapsed_ms+1500&&approved.readAtUnixMs<receipt.actionAtUnixMs!,
      'Steer prefix approval receipt does not match its observed action and clock');
  }
  const frames=raw.frames.filter((f:any)=>f.elapsed_ms<=through);
  const events=raw.events.filter((e:any)=>e.elapsed_ms<=through);
  fail(frames.length>=2&&frames.every((f:any)=>f.elapsed_ms<=through),'Prefix has no bounded native frames');
  // This new derived clip is complete only through the verified checkpoint.
  // Never mutate/relabel the failed raw file; provenance below retains its status.
  const derived={...raw,result:'passed',frames,events};
  const normalized=adaptRecorderV1(derived,audioPath);
  return {...normalized,provenance:{
    version:1,kind:'reviewed-production-prefix',sourceResult:'failed',sourceChapter:'t3',
    throughMs:through,confirmedThrough,failure:review.failure,
    rawTimelineSha256:review.rawTimelineSha256,rawAssetsSha256:review.rawAssetsSha256,
    independentChangeReceiptSha256:review.independentChangeReceiptSha256,
    independentSteerReceiptSha256:review.independentSteerReceiptSha256,
    independentApprovalReceiptSha256:review.independentApprovalReceiptSha256,
    releaseVerificationSha256:review.releaseVerificationSha256,releaseCommit:review.releaseCommit,
    assetsSha256:assetHashes.split(','),...(steering?{steerResultId:receipt.resultId,approvalResultId:approval!.resultId,runId:receipt.runId}:{changeResultId:receipt.resultId}),
    privacyAndClaimsReviewed:true,frameCount:normalized.frames.length,
  }};
}
