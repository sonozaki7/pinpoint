#!/usr/bin/env node
// Convert one reviewed v1 frame take into native-size, normal-speed edit media.
import {copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {basename, dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {adaptProofClock,adaptRecorderV1,adaptTimeline} from '../src/pinpoint-live/timeline.ts';
import {parseReadback,publicAnswerBody} from '../src/pinpoint-live/readback.ts';
import {reviewedProductionPrefix} from '../src/pinpoint-live/prefix.ts';
import {nativeDisplayOnBlack} from './native-display.mjs';
import {reviewedGmailSegment} from '../src/pinpoint-live/segment.ts';
import {parseConnectionReview} from '../src/pinpoint-live/connection.ts';

const film=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const pub=join(film,'public');
const check=(ok,msg)=>{if(!ok)throw new Error(msg);};
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const unsafe=/(?:\/(?:Users|home|private|tmp|var\/folders)\/|\b[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:api[_ -]?key|password|bearer|secret|token)\s*[:=]\s*\S+)/i;
const ffq=p=>`'${p.replaceAll("'", "'\\''")}'`;
const file=(root,rel)=>{
  const p=join(root,rel);
  check(existsSync(p)&&lstatSync(p).isFile()&&realpathSync(p).startsWith(realpathSync(root)+sep),'A source file is missing or unsafe');
  return p;
};

function ingest(prefix=false,segment=false){
  const [dir,id,confirmed,reviewPath]=process.argv.slice(prefix||segment?3:2);
  check(dir&&id&&/^[A-Za-z0-9_-]+$/.test(id)&&confirmed===(segment?'--reviewed-segment':prefix?'--reviewed-prefix':'--reviewed-frames')&&(!(prefix||segment)||reviewPath),
    segment?'usage: node scripts/ingest-live.mjs segment <take-directory> <slug> --reviewed-segment <review.json>':
    prefix?'usage: node scripts/ingest-live.mjs prefix <take-directory> <slug> --reviewed-prefix <review.json>':
      'usage: node scripts/ingest-live.mjs <take-directory> <slug> --reviewed-frames');
  const source=realpathSync(dir);
  const target=join(pub,'live-take',id);
  check(!existsSync(target),'Take already exists; choose a new slug so existing reviews remain intact');
  const rel=`live-take/${id}`;
  const rawBytes=readFileSync(file(source,'timeline.json'),'utf8'),raw=JSON.parse(rawBytes);
  const review=prefix||segment?JSON.parse(readFileSync(reviewPath,'utf8')):undefined;
  const normalized=segment?reviewedGmailSegment({rawBytes,
    assetBytes:readFileSync(file(source,'asset-hashes.json'),'utf8'),
    receiptBytes:readFileSync(file(source,'readbacks/gmail-sent.json'),'utf8'),
    releaseBytes:readFileSync(file(resolve(film,'../out/live'),'verified-production-assets.json'),'utf8'),review,
  },p=>`${rel}/${p}`):prefix?reviewedProductionPrefix({rawBytes,
    assetBytes:readFileSync(file(source,'asset-hashes.json'),'utf8'),
    receiptBytes:readFileSync(file(source,review?.failure==='result-wait-timeout'?'readbacks/same-run-steer.json':'readbacks/change-received.json'),'utf8'),
    ...(review?.failure==='result-wait-timeout'?{approvalBytes:readFileSync(file(source,'readbacks/approved-run.json'),'utf8')}:{ }),
    releaseBytes:readFileSync(file(resolve(film,'../out/live'),'verified-production-assets.json'),'utf8'),
    review,
  },p=>`${rel}/${p}`):adaptRecorderV1(raw,p=>`${rel}/${p}`);
  const {frames,timeline}=normalized;
  // Raw T3 result events can carry hidden Markdown targets unrelated to the
  // selected view. Normalize just the text metadata; never edit G2 pixels.
  for(const e of timeline.events){
    if(e.kind==='result'&&['original','revision','completed'].includes(e.mode)&&e.text)e.text=publicAnswerBody(e.text);
  }
  check(!unsafe.test(JSON.stringify(timeline)), 'Remove private text from the source and retake; do not alter G2 pixels');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const temp=mkdtempSync(join(dirname(target),'.build-'));
  try{
    const list=join(temp,'frames.txt');
    const lines=['ffconcat version 1.0'];
    for(const [i,f] of frames.entries()){
      const p=file(source,f.file);
      const next=frames[i+1]?.t;
      lines.push(`file ${ffq(p)}`,'option framerate 1000');
      if(next!==undefined){
        check(next-f.t<=1000,'Recorder lost frames for more than one second; retake instead of assuming what was on screen');
        lines.push(`duration ${((next-f.t)/1000).toFixed(3)}`);
      }
    }
    writeFileSync(list,lines.join('\n')+'\n',{mode:0o600});
    const mp4=join(temp,'g2.mp4');
    // The concat demuxer can infer a long duration for the last PNG. Give it
    // just one master frame beyond the final actual timestamp, not a fake hold.
    const exact=((frames.at(-1).t-frames[0].t+1000/30)/1000).toFixed(6);
    execFileSync('ffmpeg',['-hide_banner','-nostdin','-v','error','-f','concat','-safe','0','-i',list,
      '-vf',`${nativeDisplayOnBlack},fps=30:round=near`,'-t',exact,'-c:v','libx264rgb','-crf','0','-preset','fast','-pix_fmt','rgb24','-movflags','+faststart',mp4],{stdio:'pipe'});
    rmSync(list);
    const [w,h]=execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height','-of','csv=p=0',mp4],{encoding:'utf8'}).trim().split(',').map(Number);
    check(w===576&&h===288 || w===1152&&h===576,'Capture must be the original 576×288 G2 viewport, at 1× or 2×');
    const timelineFile=join(temp,'timeline.json');
    writeFileSync(timelineFile,JSON.stringify(timeline,null,2)+'\n',{mode:0o600});
    const sha256={[`${rel}/g2.mp4`]:hash(mp4),[`${rel}/timeline.json`]:hash(timelineFile)};
    for(const e of timeline.events.filter(e=>e.kind==='voice')){
      if(sha256[e.audio])continue;
      const speaker=join(dirname(source),'voice');
      const p=file(speaker,basename(e.audio));
      const dest=join(temp,'voice',basename(e.audio));
      mkdirSync(dirname(dest),{recursive:true,mode:0o700});
      copyFileSync(p,dest);
      sha256[e.audio]=hash(dest);
      if(e.clipSha256)check(sha256[e.audio]===e.clipSha256,'WAV bytes differ from the clip logged by the recorder');
    }
    let reviewedPrefix,reviewedSegment;
    if(prefix){
      const review=`${rel}/prefix-review.json`;
      writeFileSync(join(temp,'prefix-review.json'),JSON.stringify({...normalized.provenance,
        mediaSha256:sha256[`${rel}/g2.mp4`],timelineSha256:sha256[`${rel}/timeline.json`]},null,2)+'\n',{mode:0o600});
      sha256[review]=hash(join(temp,'prefix-review.json'));
      reviewedPrefix={review,throughMs:normalized.provenance.throughMs,confirmedThrough:normalized.provenance.confirmedThrough};
    }
    if(segment){
      const review=`${rel}/segment-review.json`;
      writeFileSync(join(temp,'segment-review.json'),JSON.stringify({...normalized.provenance,
        mediaSha256:sha256[`${rel}/g2.mp4`],timelineSha256:sha256[`${rel}/timeline.json`]},null,2)+'\n',{mode:0o600});
      sha256[review]=hash(join(temp,'segment-review.json'));
      reviewedSegment={review,fromMs:normalized.provenance.fromMs,throughMs:normalized.provenance.throughMs,
        sentResultId:normalized.provenance.sentResultId};
    }
    renameSync(temp,target);
    console.log(JSON.stringify({take:{path:`${rel}/g2.mp4`,timeline:`${rel}/timeline.json`,width:w,height:h,
      videoZeroMs:frames[0].t,startedAtUnixMs:raw.startedAtUnixMs,surface:'g2-simulator',
      ...(reviewedPrefix?{reviewedPrefix}:{}),...(reviewedSegment?{reviewedSegment}:{})},sha256},null,2));
  }finally{
    if(existsSync(temp))rmSync(temp,{recursive:true,force:true});
  }
}
function checkedProofPackage(dir){
  const media=file(dir,'proof.mp4'), cut=JSON.parse(readFileSync(file(dir,'timeline.json'),'utf8'));
  const handoff=JSON.parse(readFileSync(file(dir,'film-import.json'),'utf8'));
  check(cut.source==='real-browser'&&cut.clock==='ms'&&cut.videoZeroMs===0&&
    ['t3','notion','gmail'].includes(handoff.take?.surface)&&Number.isInteger(cut.startedAtUnixMs)&&
    Number.isInteger(cut.durationMs)&&cut.durationMs>0,'Expected a real scoped browser proof package, not a fixture');
  const digests=Object.entries(handoff.sha256??{});
  check(digests.find(([k])=>k.endsWith('/proof.mp4'))?.[1]===hash(media) &&
    digests.find(([k])=>k.endsWith('/timeline.json'))?.[1]===hash(file(dir,'timeline.json')),
    'Source proof bytes do not match the packaged media and timeline hashes');
  const events=adaptTimeline(cut);
  check(events.some(e=>e.kind==='result'&&e.resultId&&e.text) && events.every(e=>e.t<cut.durationMs),
    'Scoped browser proof needs a verified result in the captured interval');
  return {media,kind:'mp4',slide:{clock:'ms',events},origin:cut.startedAtUnixMs,service:handoff.take.surface,
    focus:handoff.focus,size:{width:cut.width,height:cut.height}};
}
function legacyProof(media,receiptPath){
  check(receiptPath,'A standalone proof-pack file needs the reviewed receipt file');
  const kind=media.match(/\.(mp4|png|jpe?g)$/i)?.[1]?.toLowerCase();
  check(kind,'Expected a content-only proof MP4 or approved still');
  const still=kind!=='mp4';
  const proofInfo=JSON.parse(readFileSync(media.replace(/\.(?:mp4|png|jpe?g)$/i,'.json'),'utf8'));
  const receipts=JSON.parse(readFileSync(receiptPath,'utf8'));
  check(['t3','notion','gmail'].includes(proofInfo.chapter) && proofInfo.clock==='unix_ms (Mac)' &&
    proofInfo.origin==='real browser preview (scoped before capture)',
    'Proof needs the real application sidecar written by proof-pack (or a scoped still with the same metadata)');
  const origin=still?receipts.captureAtUnixMs:proofInfo.startedAtUnixMs;
  check(Number.isInteger(origin)&&origin>0,'Proof needs the precise Mac clock timestamp: no guessed still time');
  return {media,kind,origin,service:proofInfo.chapter,receipts,still};
}
function ingestProof(){
  const [,,,input,id,confirmed,receiptPath]=process.argv;
  check(input&&id&&/^[A-Za-z0-9_-]+$/.test(id)&&confirmed==='--reviewed-proof',
    'usage: node scripts/ingest-live.mjs proof <scoped-proof-folder|proof-pack.mp4|png> <slug> --reviewed-proof [receipts.json]');
  const from=realpathSync(input);
  const loaded=lstatSync(from).isDirectory()?checkedProofPackage(from):legacyProof(from,receiptPath);
  const {media,kind,origin,service,focus}=loaded;
  const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-show_format','-of','json',media],{encoding:'utf8'}));
  const v=probe.streams.find(v=>v.codec_type==='video');
  check(v?.width>0&&v.height>0,'Proof dimensions could not be read');
  check(!loaded.size||loaded.size.width===v.width&&loaded.size.height===v.height,
    'Proof metadata dimensions do not match the captured video');
  const duration=loaded.still?0:Math.floor(Number(v.duration??probe.format.duration)*1000);
  check(loaded.still||duration>0,'Proof recording has no measurable duration');
  const timeline=loaded.slide??adaptProofClock(loaded.receipts,origin,duration,loaded.still);
  check(!unsafe.test(JSON.stringify(timeline)),'Proof text still contains a private address or path');
  const target=join(pub,'live-take',id);
  check(!existsSync(target),'Proof slug already exists; preserve the prior reviewed file');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const temp=mkdtempSync(join(dirname(target),'.build-'));
  const rel=`live-take/${id}`;
  try{
    const path=join(temp,`proof.${kind}`), timelineFile=join(temp,'timeline.json');
    copyFileSync(media,path);
    writeFileSync(timelineFile,JSON.stringify(timeline,null,2)+'\n',{mode:0o600});
    const take={path:`${rel}/proof.${kind}`,timeline:`${rel}/timeline.json`,
      width:v.width,height:v.height,videoZeroMs:0,startedAtUnixMs:origin,surface:service};
    const sha256={[take.path]:hash(path),[take.timeline]:hash(timelineFile)};
    renameSync(temp,target);
    console.log(JSON.stringify({take,focus,sha256},null,2));
  }finally{
    if(existsSync(temp))rmSync(temp,{recursive:true,force:true});
  }
}

function ingestReadback(){
  const [,,,input,id,confirmed]=process.argv;
  check(input&&id&&/^[A-Za-z0-9_-]+$/.test(id)&&confirmed==='--reviewed-readback',
    'usage: node scripts/ingest-live.mjs readback <service-record.json> <slug> --reviewed-readback');
  const r=parseReadback(JSON.parse(readFileSync(input,'utf8')));
  if(r.shot==='original-plan'){
    const original=resolve(process.env.PINPOINT_ORIGINAL_ANSWER??join(film,'../out/live/rehearsal-plan.md'));
    const raw=readFileSync(original,'utf8'), digest=hash(original);
    const trimmed=createHash('sha256').update(raw.trim()).digest('hex');
    check(raw.trim()===r.text.trim()||r.sourceSha256===digest||r.sourceSha256===trimmed,
      'Original readback does not match the independently retained full source answer');
    r.sourceSha256=digest;
    r.text=publicAnswerBody(r.text);
  }
  check(!unsafe.test(JSON.stringify(r)),'Readback text still has a private path or address');
  const target=join(pub,'live-take',id);
  check(!existsSync(target),'Readback slug already exists; preserve the prior approval');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const temp=mkdtempSync(join(dirname(target),'.build-'));
  const rel=`live-take/${id}/readback.json`;
  try{
    const dest=join(temp,'readback.json');
    writeFileSync(dest,JSON.stringify(r,null,2)+'\n',{mode:0o600});
    const sha256={[rel]:hash(dest)};
    renameSync(temp,target);
    console.log(JSON.stringify({readbacks:{[id]:rel},sha256},null,2));
  }finally{
    if(existsSync(temp))rmSync(temp,{recursive:true,force:true});
  }
}

function ingestConnection(){
  const [,,,dir,id,confirmed]=process.argv;
  check(dir&&id&&/^[A-Za-z0-9_-]+$/.test(id)&&confirmed==='--reviewed-connection',
    'usage: node scripts/ingest-live.mjs connection <directory> <slug> --reviewed-connection');
  const source=realpathSync(dir),review=parseConnectionReview(JSON.parse(readFileSync(file(source,'connection-review.json'),'utf8')));
  const inboxCrop=process.argv[6]==='--inbox-crop'?process.argv[7]?.split(',').map(Number):undefined;
  check(!inboxCrop||inboxCrop.length===4&&inboxCrop.every(Number.isInteger),'Invalid literal inbox viewport crop');
  check(hash(file(source,'status.json'))===review.statusReceiptSha256,'Connection status receipt bytes changed after review');
  const target=join(pub,'live-take',id);check(!existsSync(target),'Connection slug already exists; keep the earlier reviewed assets intact');
  mkdirSync(dirname(target),{recursive:true,mode:0o700});const temp=mkdtempSync(join(dirname(target),'.build-'));
  const rel=`live-take/${id}`,takes={},sha256={};
  try{
    for(const media of review.media){
      const raw=file(source,media.file);check(hash(raw)===media.sha256,'Connection source image bytes changed after review');
      const name=media.stage+'.png',dest=join(temp,name);
      const crop=media.stage==='inbox'?inboxCrop:undefined;
      if(crop)check(crop[0]>=0&&crop[1]>=0&&crop[2]>0&&crop[3]>0&&crop[0]+crop[2]<=media.width&&crop[1]+crop[3]<=media.height,'Inbox crop exceeds the genuine original viewport');
      if(media.stage==='inbox')execFileSync('ffmpeg',['-v','error','-i',raw,'-vf',nativeDisplayOnBlack+(crop?`,crop=${crop[2]}:${crop[3]}:${crop[0]}:${crop[1]}`:''),'-frames:v','1',dest],{stdio:'pipe'});
      else copyFileSync(raw,dest);
      const size=execFileSync('ffprobe',['-v','error','-show_entries','stream=width,height','-of','csv=p=0',dest],{encoding:'utf8'}).trim().split(',').map(Number);
      check(size[0]===(crop?.[2]??media.width)&&size[1]===(crop?.[3]??media.height),'Connection image dimensions changed');
      const timeline=media.stage+'.json';writeFileSync(join(temp,timeline),JSON.stringify({clock:'ms',events:[{t:0,kind:'result',screen:media.stage,label:'Captured '+media.stage+' state'}]})+'\n');
      takes[media.stage]={path:`${rel}/${name}`,timeline:`${rel}/${timeline}`,width:size[0],height:size[1],videoZeroMs:0,
        startedAtUnixMs:media.observedAtUnixMs,surface:'connection',connectionStage:media.stage};
      sha256[`${rel}/${name}`]=hash(dest);sha256[`${rel}/${timeline}`]=hash(join(temp,timeline));
    }
    const publicReview={...review,staged:Object.entries(takes).map(([stage,take])=>({stage,path:take.path,sha256:sha256[take.path],
      ...(stage==='inbox'?{blackComposite:true,...(inboxCrop?{literalViewportCrop:inboxCrop}:{})}:{})}))};
    check(!unsafe.test(JSON.stringify(publicReview)),'Private text in connection review; never stage it');
    const r=`${rel}/connection-review.json`;writeFileSync(join(temp,'connection-review.json'),JSON.stringify(publicReview,null,2)+'\n');sha256[r]=hash(join(temp,'connection-review.json'));
    renameSync(temp,target);console.log(JSON.stringify({takes,connectionReview:r,sha256},null,2));
  }finally{if(existsSync(temp))rmSync(temp,{recursive:true,force:true});}
}

try{
  if(process.argv[2]==='prefix')ingest(true);
  else if(process.argv[2]==='segment')ingest(false,true);
  else if(process.argv[2]==='proof')ingestProof();
  else if(process.argv[2]==='readback')ingestReadback();
  else if(process.argv[2]==='connection')ingestConnection();
  else ingest();
}catch(e){console.error(e.message);process.exitCode=1;}
