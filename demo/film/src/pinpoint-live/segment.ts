// A successful source may deliberately stop native capture for privacy. Import
// only the actual continuous correction segment, never a synthetic gap/hold.
import {createHash} from 'node:crypto';
import {adaptRecorderV1} from './timeline.ts';
import {parseReadback} from './readback.ts';
import {material} from './material.ts';
const fail=(ok:unknown,message:string)=>{if(!ok)throw new Error(message);};
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const sha=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
export type SegmentReview={version:1;kind:'reviewed-production-segment';segment:1;fromMs:number;throughMs:number;
  rawTimelineSha256:string;rawAssetsSha256:string;independentSentReceiptSha256:string;
  releaseVerificationSha256:string;releaseCommit:string;privacyAndClaimsReviewed:true};
export function reviewedGmailSegment(input:{rawBytes:string;assetBytes:string;receiptBytes:string;releaseBytes:string;review:unknown},audioPath:(p:string)=>string){
  const review=input.review as Partial<SegmentReview>;
  fail(review?.version===1&&review.kind==='reviewed-production-segment'&&review.segment===1&&
    review.privacyAndClaimsReviewed===true,'Segment needs its explicit bounded privacy review');
  for(const [key,bytes]of [['rawTimelineSha256',input.rawBytes],['rawAssetsSha256',input.assetBytes],
    ['independentSentReceiptSha256',input.receiptBytes],['releaseVerificationSha256',input.releaseBytes]]as const)
    fail(sha(review[key])&&review[key]===digest(bytes),`Segment review hash changed: ${key}`);
  const raw=JSON.parse(input.rawBytes),assets=JSON.parse(input.assetBytes),release=JSON.parse(input.releaseBytes);
  fail(raw.version===1&&raw.result==='passed'&&raw.chapter==='gmail'&&raw.productionEligible===true&&
    raw.environment==='live production'&&Number.isInteger(raw.startedAtUnixMs)&&Array.isArray(raw.events)&&Array.isArray(raw.frames),
    'Only a successful production Gmail take can supply this privacy segment');
  fail(typeof review.releaseCommit==='string'&&/^[a-f0-9]{40}$/.test(review.releaseCommit)&&
    assets.readerBuild===true&&assets.source==='https://pinpoint.qolso.com/app/'&&sha(assets.operatorScriptSha256)&&
    sha(assets.originalHtmlSha256)&&Array.isArray(assets.assets)&&assets.assets.length>=2&&
    assets.assets.every((a:any)=>/^\/app\/assets\/[a-zA-Z0-9_.-]+\.(?:m?js|css)$/.test(a.path)&&sha(a.sha256)),
    'Segment must use the exact released production app');
  const assetHashes=assets.assets.map((a:any)=>a.sha256).sort().join(',');
  fail(release.result==='passed'&&release.releaseCommit===review.releaseCommit&&release.assetHashes===assetHashes&&
    raw.events.some((e:any)=>e.label==='Desk listener verified locally with lsof'&&e.deskCommit===review.releaseCommit&&e.binding==='127.0.0.1 only (lsof)'),
    'Segment release and deployed asset verification do not match');
  const frames=raw.frames.filter((f:any)=>f.segment===1);
  fail(frames.length>=2&&review.fromMs===frames[0].elapsed_ms&&review.throughMs===frames.at(-1).elapsed_ms&&
    frames.every((f:any,i:number)=>!i||f.elapsed_ms>frames[i-1].elapsed_ms&&f.elapsed_ms-frames[i-1].elapsed_ms<=1000)&&
    raw.frames.every((f:any)=>f.segment===1||f.segment===2&&f.elapsed_ms>review.throughMs!),
    'Segment must be the exact continuously captured first native segment');
  const receiptRaw=JSON.parse(input.receiptBytes),receipt=parseReadback(receiptRaw);
  const send=raw.events.filter((e:any)=>e.type==='input'&&e.gesture==='tap'&&/send email/i.test(e.guideLabel??''));
  fail(receiptRaw.kind==='result'&&receipt.service==='gmail'&&receipt.shot==='gmail-sent'&&receipt.mode==='self-sent'&&
    receiptRaw.inSent===true&&receiptRaw.selfOnly===true&&receipt.text==='Install the beta using the QR code.'&&
    send.length===1&&send[0].elapsed_ms>review.throughMs!&&
    raw.events.some((e:any)=>e.label==='Verified visible To: you before countdown and exact self-only recipient'&&
      e.server?.mode==='self-only'&&e.server.attachments===0&&e.elapsed_ms>review.throughMs!&&e.elapsed_ms<=send[0].elapsed_ms)&&
    raw.events.some((e:any)=>e.type==='result'&&e.mode==='self-sent'&&e.resultId===receipt.resultId&&e.text===receipt.text&&
      e.elapsed_ms>send[0].elapsed_ms&&Math.abs(raw.startedAtUnixMs+e.elapsed_ms-receipt.readAtUnixMs)<=1500)&&
    receipt.readAtUnixMs>=raw.startedAtUnixMs+send[0].elapsed_ms,
    'Segment needs the exact independent self-only Sent proof and one real off-screen send');
  const events=raw.events.filter((e:any)=>e.elapsed_ms>=review.fromMs!&&e.elapsed_ms<=review.throughMs!);
  fail(events.filter((e:any)=>e.type==='input'&&e.gesture==='voice').length===1&&
    events.some((e:any)=>e.type==='input'&&e.gesture==='voice'&&e.spokenWords===material.gmail.spoken)&&
    !events.some((e:any)=>e.type==='input'&&/send|post|approv/i.test(e.guideLabel??e.label??'')),
    'The native segment is correction-only; do not claim to show Send');
  const normalized=adaptRecorderV1({...raw,frames,events},audioPath);
  return {...normalized,provenance:{...review,sourceResult:'passed',sourceChapter:'gmail',
    allowedShot:'gmail-action',sentResultId:receipt.resultId,frameCount:frames.length,
    disclosure:'Voice correction · Send not shown.'}};
}
