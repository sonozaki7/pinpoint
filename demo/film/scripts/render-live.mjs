#!/usr/bin/env node
// Node 22+, existing film dependencies, FFmpeg, and the local Kokoro setup.
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {bundle} from '@remotion/bundler';
import {openBrowser, selectComposition, renderMedia, renderStill} from '@remotion/renderer';
import {compileEdit, isStill, toFrame} from '../src/pinpoint-live/edit.ts';
import {adaptTimeline} from '../src/pinpoint-live/timeline.ts';
import {boxes,story,storyFor} from '../src/pinpoint-live/data.ts';
import {parseConnectionReview} from '../src/pinpoint-live/connection.ts';
import {fixtureProof,parseReadback,publicAnswerBody} from '../src/pinpoint-live/readback.ts';
import {answerWords,approximateWordCount,material} from '../src/pinpoint-live/material.ts';

const film=resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out=resolve(film,'../out');
const pub=join(film,'public');
const audioDir=join(pub,'live-audio');
const entry=join(film,'src/pinpoint-live/index.tsx');
const mode=process.argv[2]??'preview';
const stem=process.env.PINPOINT_FILM_STEM??'pinpoint-live';
if(!/^pinpoint-[a-z0-9-]+$/.test(stem))throw new Error('Invalid film output stem');
const json=file=>JSON.parse(readFileSync(file,'utf8'));
const run=(cmd,args,opts)=>execFileSync(cmd,args,{encoding:'utf8',maxBuffer:64*1024*1024,...opts});
const ff=(args)=>run('ffmpeg',['-hide_banner','-nostdin','-v','error','-y',...args]);
const probe=p=>JSON.parse(run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',p]));
const digest=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const evidenceRef=id=>typeof id==='string'&&id?(/^[0-9a-f]{16}$/.test(id)?id:createHash('sha256').update(id).digest('hex').slice(0,16)):undefined;
const normalizedRefs=o=>({...o,resultId:evidenceRef(o.resultId),threadId:evidenceRef(o.threadId),runId:evidenceRef(o.runId)});
const duration=p=>Math.ceil(Number(probe(p).format.duration)*1000);
const verify=(ok,why)=>{if(!ok)throw new Error(why);};
const devChrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browserExecutable=process.env.REMOTION_CHROME||(existsSync(devChrome)?devChrome:undefined);
const font='/System/Library/Fonts/Supplemental/Arial.ttf';
const unsafe=/(?:\/(?:Users|home|private|tmp|var\/folders)\/|\b[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:api[_ -]?key|password|bearer|secret|token)\s*[:=]\s*\S+)/i;

function reviewedFile(rel,manifest){
  verify(typeof rel==='string' && /^live-take\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+$/.test(rel),
    'Capture paths must be under public/live-take/ with simple film-safe file names');
  const p=join(pub,rel);
  verify(existsSync(p) && lstatSync(p).isFile() && realpathSync(p).startsWith(realpathSync(pub)+sep+'live-take'+sep),
    'A reviewed media or timeline file is missing or is a symlink');
  verify(digest(p)===manifest.review?.sha256?.[rel],`File is not covered by the review hash: ${basename(rel)}`);
  return p;
}
function mediaInfo(p,key){
  const meta=probe(p);
  const stream=meta.streams.find(s=>s.codec_type==='video');
  verify(stream?.width>0 && stream.height>0,`No video stream: ${key}`);
  return {width:stream.width,height:stream.height,durationMs:isStill(p)?0:Math.floor(Number(stream.duration??meta.format.duration)*1000)};
}
function sourceTakes(manifest){
  const takes={}, speech={};
  verify(manifest && manifest.takes && manifest.shots && manifest.claims &&
    manifest.review?.releaseCode===true && manifest.review?.privacyAndClaimsReviewed===true,
    'Final render requires the real take manifest and a signed-off privacy, evidence and release-code review');
  verify(!unsafe.test(JSON.stringify(manifest)),'Remove email addresses, IPs and secrets from the film manifest');
  const connection=manifest.edition==='judges'?parseConnectionReview(json(reviewedFile(manifest.connectionReview,manifest))):undefined;
  const connectionStaged=connection?json(reviewedFile(manifest.connectionReview,manifest)).staged:undefined;
  const used=new Set();
  for(const s of Object.values(manifest.shots)){
    if(s.source?.take)used.add(s.source.take);
    if(s.wait?.take)used.add(s.wait.take);
    if(s.wait?.from?.take&&manifest.takes[s.wait.from.take])used.add(s.wait.from.take);
    if(s.wait?.to?.take&&manifest.takes[s.wait.to.take])used.add(s.wait.to.take);
  }
  for(const id of used){
    const take=manifest.takes[id];
    verify(take,`Missing source manifest for take ${id}`);
    verify(/^[A-Za-z0-9_-]+$/.test(id) && Number.isInteger(take.videoZeroMs) && take.videoZeroMs>=0,
      'Take IDs and videoZeroMs must be valid');
    const p=reviewedFile(take.path,manifest);
    if(take.surface==='connection')verify(connection&&Array.isArray(connectionStaged)&&connectionStaged.some(s=>
      s.stage===take.connectionStage&&s.path===take.path&&s.sha256===digest(p)),
      'Connection capture does not match its reviewed actual state');
    verify(/\.(mp4|png|jpe?g)$/i.test(p),'A take must be an MP4 or a proof still');
    const timeline=reviewedFile(take.timeline,manifest);
    if(take.reviewedPrefix){
      const prefix=json(reviewedFile(take.reviewedPrefix.review,manifest));
      verify(prefix.kind==='reviewed-production-prefix'&&prefix.sourceResult==='failed'&&prefix.sourceChapter==='t3'&&
        ((prefix.confirmedThrough==='send-change'&&prefix.failure==='revision-excerpt-selection')||
          (prefix.confirmedThrough==='steer'&&prefix.failure==='result-wait-timeout'&&
            /^[a-f0-9]{64}$/.test(prefix.independentApprovalReceiptSha256)&&/^[a-f0-9]{64}$/.test(prefix.independentSteerReceiptSha256)&&
            prefix.runId&&prefix.approvalResultId&&prefix.steerResultId))&&
        prefix.confirmedThrough===(take.reviewedPrefix.confirmedThrough??'send-change')&&
        prefix.throughMs===take.reviewedPrefix.throughMs&&prefix.privacyAndClaimsReviewed===true&&
        /^[a-f0-9]{40}$/.test(prefix.releaseCommit)&&prefix.mediaSha256===digest(p)&&prefix.timelineSha256===digest(timeline),
        'Derived prefix provenance or media has changed');
    }
    if(take.reviewedSegment){
      const segment=json(reviewedFile(take.reviewedSegment.review,manifest));
      verify(segment.kind==='reviewed-production-segment'&&segment.sourceResult==='passed'&&segment.sourceChapter==='gmail'&&
        segment.segment===1&&segment.allowedShot==='gmail-action'&&segment.privacyAndClaimsReviewed===true&&
        segment.disclosure==='Voice correction · Send not shown.'&&/^[a-f0-9]{40}$/.test(segment.releaseCommit)&&
        /^[a-f0-9]{64}$/.test(segment.independentSentReceiptSha256)&&segment.sentResultId===take.reviewedSegment.sentResultId&&
        segment.fromMs===take.reviewedSegment.fromMs&&segment.throughMs===take.reviewedSegment.throughMs&&
        segment.mediaSha256===digest(p)&&segment.timelineSha256===digest(timeline),
        'Gmail segment provenance or bounded native media has changed');
    }
    const events=adaptTimeline(json(timeline)).map(normalizedRefs);
    verify(!unsafe.test(JSON.stringify(events)),`Take ${id}: use a film-safe edit of the timeline (no addresses or secrets)`);
    const media=mediaInfo(p,id);
    verify(media.width===take.width && media.height===take.height,`Take ${id}: recorded dimensions differ from the manifest`);
    for(const e of events.filter(e=>e.kind==='voice')){
      if(e.clipSha256)verify(manifest.review.sha256[e.audio]===e.clipSha256,'Voice file no longer matches the recorded clip hash');
      if (!speech[e.audio]){
        const a=reviewedFile(e.audio,manifest);
        const meta=probe(a);
        verify(meta.streams.some(s=>s.codec_type==='audio') && !meta.streams.some(s=>s.codec_type==='video'),'Spoken take must be an audio-only file');
        speech[e.audio]={src:e.audio,atMs:0,ms:duration(a)};
      }
    }
    takes[id]={...take,...media,events};
  }
  return {takes,speech};
}

function renderAssets(props, temp, manifest){
  const dir=join(temp,'public');
  const paths=new Set(['stills/final/walk-street.jpg','stills/final/walk-crossing.jpg','stills/final/cafe.jpg']);
  if(props.click)paths.add(props.click);
  for(const beat of props.beats){
    if(beat.capture)paths.add(beat.capture.path);
    for(const page of beat.capture?.pageStills??[])paths.add(page.path);
    for(const v of beat.voices)paths.add(v.src);
  }
  for(const rel of paths){
    let src=rel.startsWith('live-take/')?reviewedFile(rel,manifest):join(pub,rel);
    if(rel.startsWith('preview-native/')){
      verify(props.mode==='preview','Native UI check frames are preview only');
      src=join(out,'live-ui-checks',rel.slice('preview-native/'.length));
      if(rel==='preview-native/rehearsal-import.png'){
        const provenance=json(join(out,'live/verified-rehearsal.json'));
        src=provenance.transcriptFrame;
        verify(provenance.result==='passed'&&realpathSync(src).startsWith(realpathSync(join(out,'live'))+sep),'No passed rehearsal transcript frame to stage');
      }
    }
    const into=join(dir,rel);
    mkdirSync(dirname(into),{recursive:true,mode:0o700});
    copyFileSync(src,into);
    if(rel.startsWith('live-take/'))verify(digest(into)===manifest.review.sha256[rel],'A reviewed media file changed before rendering');
  }
  return dir;
}
function originalAnswer(){
  // Private source is counted locally, never placed in public/ or sent to Remotion.
  const source=resolve(process.env.PINPOINT_ORIGINAL_ANSWER??join(out,'live/rehearsal-plan.md'));
  if(!existsSync(source))return undefined;
  const raw=readFileSync(source,'utf8');
  verify(raw.includes(material.change.before),'Original answer does not contain the real planned change target');
  const lines=[
    'This is a release-package concern, not evidence of a network failure.',
    'The extra entries do not replace or block the cloud entry.',
    'Keep the local server defaults and overrides.',
    'A second manifest adds upkeep and a risk of packaging the wrong one.',
    'The current need does not justify it.',
    material.change.before,
    'Check the build inputs separately so a local server override cannot slip into the release bundle.',
    'This proves what was packaged, not what a phone can reach or what the store will accept.',
    'Until it happens, phone networking and live CORS remain unverified.',
  ];
  const previewPlan=[lines.slice(0,2),lines.slice(2,5),lines.slice(5,7),lines.slice(7,9)]
    .map(part=>part.filter(line=>raw.includes(line)).join(' ')).filter(Boolean);
  const publicBody=publicAnswerBody(raw);
  verify(!unsafe.test(publicBody),'The opening contains a private address or path even after removing hidden targets');
  return {sha256:digest(source),wordCount:answerWords(raw),previewPlan,publicBody,
    trimmedSha:createHash('sha256').update(raw.trim()).digest('hex')};
}

function readbacksOf(manifest,original){
  const result={};
  const keys=new Set(Object.values(manifest.shots).filter(s=>s.proof?.kind==='readback').map(s=>s.proof.record));
  for(const key of keys){
    const p=reviewedFile(manifest.readbacks?.[key],manifest);
    const r=normalizedRefs(parseReadback(json(p)));
    if(r.shot==='original-plan'){
      verify(original,'Original readback needs the complete answer for the edit');
      const sha=createHash('sha256').update(r.text.trim()).digest('hex');
      verify(sha===original.trimmedSha||r.sourceSha256===original.sha256||r.sourceSha256===original.trimmedSha,
        'Fresh opening readback does not match the complete original answer');
      r.sourceSha256=original.sha256;
      r.text=publicAnswerBody(r.text);
    }
    verify(!unsafe.test(JSON.stringify(r)),'A readback contains private text; choose a clean readback or a scoped recording');
    result[key]=r;
  }
  return result;
}

function audio(final,original,manifest){
  const currentAudioDir=manifest?.edition==='judges'?join(audioDir,'judges'):audioDir;
  const audioRel=manifest?.edition==='judges'?'live-audio/judges':'live-audio';
  mkdirSync(currentAudioDir,{recursive:true,mode:0o700});
  const lines=storyFor(manifest?.edition).filter(b=>b.narration).map(b=>({id:b.id,
    text:b.id==='reply-why'&&manifest?.replyReason?manifest.replyReason:
      b.id==='long-plan'&&!original?'My agent wrote a long plan for our release.':
      b.narration.replace('{words}',String(approximateWordCount(original?.wordCount??0))),
    out:join(currentAudioDir,`${b.id}.wav`)}));
  const job={model:join(film,'.models/kokoro-v1.0.onnx'),voices:join(film,'.models/voices-v1.0.bin'),voice:'af_heart',
    speed:.99,lang:'en-us',result:join(currentAudioDir,'narrator-lengths.json'),lines};
  const jobPath=join(currentAudioDir,'narrator-job.json'), serialized=JSON.stringify(job,null,2);
  if(!existsSync(jobPath)||readFileSync(jobPath,'utf8')!==serialized||!existsSync(job.result)||!lines.every(l=>existsSync(l.out))){
    writeFileSync(jobPath,serialized,{mode:0o600});
    run(join(film,'.venv/bin/python'),[join(film,'scripts/kokoro_tts.py'),jobPath],{stdio:['ignore','inherit','inherit']});
  }
  const click='live-audio/ring.wav', clickPath=join(pub,click);
  if(!existsSync(clickPath))ff(['-f','lavfi','-i','sine=f=760:d=0.055:r=48000','-af','afade=t=out:st=0.006:d=0.049',clickPath]);
  return {narrator:Object.fromEntries(lines.map(l=>[l.id,{src:`${audioRel}/${l.id}.wav`,atMs:final&&l.id==='close'?3550:350,ms:duration(l.out)}])),click};
}

function measuredMaster(source,dest){
  // Capture stderr without echoing paths/metadata from raw footage.
  const filter='loudnorm=I=-16:TP=-1.5:LRA=11';
  const measurement=join(dirname(source),'loudness.txt');
  const fd=openSync(measurement,'w',0o600);
  try {
    run('ffmpeg',['-hide_banner','-nostdin','-i',source,'-vn','-af',filter+':print_format=json','-f','null','-'],
      {stdio:['ignore','ignore',fd]});
  } finally { closeSync(fd); }
  const m=readFileSync(measurement,'utf8').match(/\{\s*"input_i"[\s\S]*?\}/);
  verify(m,'No audio loudness measurement');
  const stats=JSON.parse(m[0]);
  verify(Number.isFinite(+stats.input_i),'The final mix has no audible narration');
  const keys={I:'input_i',TP:'input_tp',LRA:'input_lra',thresh:'input_thresh'};
  const measured=Object.entries(keys).map(([k,v])=>`measured_${k}=${Number(stats[v])}`).join(':');
  ff(['-i',source,'-c:v','copy','-af',`${filter}:${measured}:offset=${Number(stats.target_offset)}:linear=true`,
    '-c:a','aac','-b:a','192k','-ar','48000','-movflags','+faststart',dest]);
  console.log(`Mix input: ${stats.input_i} LUFS; target: −16 LUFS.`);
}

function finalRenderEvidence(props,takes,original,manifest,manifestFile,movie){
  const spoken=new Map(Object.values(takes).flatMap(t=>t.events)
    .filter(e=>e.kind==='voice').map(e=>[e.audio,e.text]));
  const captions=props.beats.flatMap(b=>b.voices.map(v=>{
    const narrator=v.src.startsWith('live-audio/');
    const text=narrator?(b.id==='reply-why'&&manifest.replyReason?manifest.replyReason:
      b.narration?.replace('{words}',String(approximateWordCount(original.wordCount)))):spoken.get(v.src);
    verify(typeof text==='string'&&text.trim(),'Final speech is missing its measured transcript');
    return {startMs:b.startMs+v.atMs,endMs:b.startMs+v.atMs+v.ms,text,
      speaker:narrator?'narrator':'prepared voice',audio:v.src};
  })).sort((a,b)=>a.startMs-b.startMs);
  for(const [i,c]of captions.entries())verify(c.startMs>=0&&c.endMs<=props.durationMs&&
    (!i||c.startMs>=captions[i-1].endMs),'Final caption clocks overlap or overrun');
  writeFileSync(join(out,`${stem}-render-evidence.json`),JSON.stringify({
    createdAt:new Date().toISOString(),mode:'final',durationMs:props.durationMs,
    frames:toFrame(props.durationMs),movieSha256:digest(movie),manifestSha256:digest(manifestFile),
    nativeCaptureReview:manifest.review,originalAnswer:manifest.originalAnswer,
    claims:manifest.claims,voiceDisclosure:props.voiceDisclosure,captions,
    connectionReview:manifest.connectionReview,
    sourceBoundary:manifest.edition==='judges'?
      'Main workflow: official Even Hub simulator, recorded production 1.2.0/release 09e3ce8, real provider actions. Connection-only setup: reviewed 1.2.1 captured states and read-only status; code entry omitted for privacy. Voice: prepared clips through a test microphone with real speech-to-text. Not physical G2/R1 footage.':
      'Official Even Hub simulator using the production app and real provider actions. Voice is prepared clips through a test microphone with real speech-to-text. Not physical G2/R1 footage.',
  },null,2)+'\n',{mode:0o600});
}
const fullStills=[['hook','hook',1.7],['read','read',16.6],['change','change',3.4],['steer','steer',5.3],
  ['t3-proof','steer-proof',4],['notion-gmail-proof','gmail-after',2.2]];
const sheetExtra=[['read / hold','read',28],['change / speak','change',8]];
const at=(beat,s,mode='preview')=>{
  let atMs=s*1000;
  if(mode==='final') {
    if(beat.proofVisibleAtMs!==undefined)
      atMs=Math.max(beat.proofVisibleAtMs+100,(beat.capture?.focusAfterMs??(beat.id==='long-plan'?1500:250))+1200);
    else if(beat.id==='read'&&beat.readFocus)
      atMs=(beat.readFocus.atMs+beat.readFocus.untilMs)/2;
    else if(['change','steer','approve'].includes(beat.id)) {
      const guide=beat.id==='steer'?beat.guides.find(g=>g.gesture==='voice'):
        beat.id==='approve'?beat.guides.find(g=>/approv/i.test(g.result)):beat.guides.find(g=>/pick/i.test(g.result));
      atMs=guide?.atMs??atMs;
    }
  }
  return toFrame(beat.startMs+Math.min(beat.ms-100,atMs));
};
const timestamp=s=>`${String(Math.floor(s/60)).padStart(2,'0')}:${String(Math.floor(s%60)).padStart(2,'0')}`;
async function gallery(browser,serveUrl,composition,props,temp){
  const dir=join(out,props.mode==='final'?`${stem}-final-stills`:`${stem}-stills`);
  mkdirSync(dir,{recursive:true});
  const by=Object.fromEntries(props.beats.map(b=>[b.id,b]));
  const common={composition,serveUrl,inputProps:props,puppeteerInstance:browser,imageFormat:'png'};
  for(const [name,id,time] of fullStills){
    const file=join(dir,`${name}.png`);
    await renderStill({...common,frame:at(by[id],time,props.mode),output:file});
  }
  if(props.edition==='judges')for(const id of ['setup-access','setup-desk','setup-connect','setup-ready','reply']){
    await renderStill({...common,frame:toFrame(by[id].startMs+Math.min(2200,by[id].ms-100)),output:join(dir,id+'.png')});
  }
  const items=props.beats.map(b=>[b.id,b.id,b.id==='change'?3.4:b.id==='approve'?5.7:b.id==='steer'?5.3:2.2]).concat(sheetExtra)
    .map(([label,id,s])=>({label,frame:label==='change / speak'?toFrame(by[id].startMs+(by[id].voices.find(v=>!v.src.startsWith('live-audio/'))?.atMs??s*1000)+200):at(by[id],s,props.mode)})).sort((a,b)=>a.frame-b.frame);
  for(const [i,t] of items.entries()){
    const raw=join(temp,'tile-raw.png'), tile=join(temp,`tile-${String(i).padStart(2,'0')}.png`);
    await renderStill({...common,frame:t.frame,output:raw,scale:.2});
    const label=`${timestamp(t.frame/30)}  ${t.label}`.replace(':','\\:');
    ff(['-i',raw,'-vf',`pad=384:252:0:0:0x0e1c15,drawtext=fontfile='${font}':text='${label}':x=12:y=225:fontsize=17:fontcolor=white`,'-frames:v','1',tile]);
  }
  ff(['-framerate','1','-i',join(temp,'tile-%02d.png'),'-vf',`tile=4x${Math.ceil(items.length/4)}:padding=6:margin=6:color=0x0a120e`,'-frames:v','1',join(out,props.mode==='final'?`${stem}-final-contact.png`:`${stem}-contact.png`)]);
  for(const [name,width] of [['read',390],['change',390],['steer',390],['read',844]]){
    const phone=join(dir,`phone-${name}-${width}.png`);
    ff(['-i',join(dir,`${name}.png`),'-vf',`scale=${width}:-1:flags=lanczos`,'-frames:v','1',phone]);
  }
}

async function proofDesignGallery(browser,serveUrl,base,original){
  const dir=join(out,'pinpoint-live-proof-designs');
  mkdirSync(dir,{recursive:true});
  for(const [id,fixture] of Object.entries(fixtureProof)){
    for(const design of ['screen','readback']){
      const props={...base,beats:base.beats.map(b=>b.id!==id?b:{...b,proofDesign:design,
        ...(design==='readback'?{readback:{text:fixture.text,fact:fixture.fact,time:'00:14:22 UTC',excerpt:false}}:
          {proofFixtureText:fixture.text})})};
      const comp=await selectComposition({serveUrl,id:'PinpointLivePreview',inputProps:props,puppeteerInstance:browser});
      await renderStill({composition:comp,serveUrl,inputProps:props,puppeteerInstance:browser,imageFormat:'png',
        frame:at(props.beats.find(b=>b.id===id),2.5),output:join(dir,`${id}-${design}.png`)});
    }
  }
  const paths=Object.keys(fixtureProof).flatMap(id=>['screen','readback'].map(design=>join(dir,`${id}-${design}.png`)));
  ff([...paths.flatMap(p=>['-i',p]),'-filter_complex',
    paths.map((_,i)=>`[${i}:v]scale=720:405:flags=lanczos[v${i}]`).join(';')+
      ';[v0][v1][v2][v3][v4][v5]xstack=inputs=6:layout=0_0|728_0|0_413|728_413|0_826|728_826:fill=0x0a120e',
    '-frames:v','1',join(dir,'comparison.png')]);
  if(original?.publicBody){
    const props={...base,beats:base.beats.map(b=>b.id==='long-plan'?{...b,proofDesign:'readback',
      readback:{text:original.publicBody,time:'00:14:22 UTC',fact:'Links and internal addresses hidden.',fullAnswer:true}}:b)};
    const comp=await selectComposition({serveUrl,id:'PinpointLivePreview',inputProps:props,puppeteerInstance:browser});
    await renderStill({composition:comp,serveUrl,inputProps:props,puppeteerInstance:browser,imageFormat:'png',
      frame:at(props.beats[0],1.5),output:join(dir,'opening-readback.png')});
  }
}

const qaGuideFrame={change:3400,approve:5700,steer:3000,reply:5100,'notion-action':2250,'gmail-action':3000};
const qaExtra=beat=>({...beat,id:'steer-countdown',chapter:'Steer',capture:{...beat.capture,path:'preview-native/steer-countdown.png'}});
const qaRehearsal=beat=>({...beat,id:'rehearsal-import',chapter:'Change',caption:'Recorder import check · rehearsal only',
  guides:[],capture:{...beat.capture,path:'preview-native/rehearsal-import.png'}});
const dimensions=[['1080p',1920,1080],['720p',1280,720],['390w',390,220]];
async function optics(common,props,temp){
  const root=join(out,'pinpoint-live-optics');
  const actions=props.beats.filter(b=>b.view==='display');
  const proof=props.beats.find(b=>b.id==='steer-proof');
  const exportOne=async(test,frame,path)=>{
    const composition=await selectComposition({serveUrl:common.serveUrl,id:'PinpointLivePreview',inputProps:test,puppeteerInstance:common.puppeteerInstance});
    await renderStill({...common,composition,inputProps:test,frame,output:path,imageFormat:'png'});
  };
  const audit=[];
  for(const look of ['before','after']){
    for(const dir of dimensions)mkdirSync(join(root,look,dir[0]),{recursive:true});
    for(const beat of actions.concat(qaExtra(actions.find(b=>b.id==='steer')))){
      const isRead=beat.id==='read';
      const baseId=beat.id==='steer-countdown'?'steer':beat.id;
      const focusFrame=toFrame(beat.startMs+(isRead?4000:qaGuideFrame[baseId]??1300));
      const beats=props.beats.map(b=>b.id===baseId?beat:b);
      const withHud={...props,beats,opticsQA:{look}};
      const at1080=join(root,look,'1080p',beat.id+'.png');
      const clean=join(temp,`${look}-${beat.id}-backdrop.png`);
      await exportOne(withHud,focusFrame,at1080);
      await exportOne({...withHud,opticsQA:{look,hideHud:true}},focusFrame,clean);
      const bounds=isRead?(look==='before'?{x:174,y:128,w:1440,h:720}:boxes.readHud):boxes.hud;
      for(const [size,w,h] of isRead?dimensions.concat([['844w-landscape',844,475]]):dimensions){
        mkdirSync(join(root,look,size),{recursive:true});
        const file=join(root,look,size,beat.id+'.png');
        const backdrop=size==='1080p'?clean:join(temp,`${look}-${beat.id}-${size}-backdrop.png`);
        if(size!=='1080p'){
          for(const [from,to] of [[at1080,file],[clean,backdrop]])ff(['-i',from,'-vf',`scale=${w}:${h}:flags=lanczos`,'-frames:v','1',to]);
        }
        audit.push({shot:beat.id,look,size,file,backdrop,w,h,bounds});
      }
    }
  }
  const checks=join(temp,'contrast-input.json');
  writeFileSync(checks,JSON.stringify(audit));
  console.log(run('python3',[join(film,'scripts/measure-live-contrast.py'),checks,join(root,'contrast.json')]).trim());
  const change=actions.find(b=>b.id==='change');
  const read=actions.find(b=>b.id==='read');
  const previewRead={...read,startMs:0,ms:10000,voices:[],waits:[]};
  const previewChange={...change,startMs:10000,ms:10000,voices:[],waits:[],
    guides:change.guides.filter(g=>g.stopMs<=10000),capture:{...change.capture,
      path:'preview-native/reader.png',pageStills:[{atMs:3400,path:'preview-native/sentence-highlighted.png'}]}};
  const preview={...props,opticsQA:{look:'after'},beats:[previewRead,previewChange],durationMs:20000};
  const comp=await selectComposition({serveUrl:common.serveUrl,id:'PinpointLivePreview',inputProps:preview,puppeteerInstance:common.puppeteerInstance});
  const path=join(out,'pinpoint-live-native-read-change.mp4');
  const started=performance.now();
  await renderMedia({...common,composition:comp,inputProps:preview,outputLocation:path,concurrency:workerCount(),scale:2/3,crf:20,muted:true});
  console.log(`Native 720p test render: ${((performance.now()-started)/1000).toFixed(1)} seconds for 600 frames.`);
  const rehearsal=qaRehearsal(change);
  await exportOne({...props,beats:props.beats.map(b=>b.id===change.id?rehearsal:b)},toFrame(rehearsal.startMs+1000),
    join(root,'rehearsal-import.png'));
  // Fact and chapter have separate lanes; check the moved green fact once.
  await exportOne({...props,beats:props.beats.map(b=>b.id!==proof.id?b:{...b,proofDesign:'readback',
    readback:{text:fixtureProof[b.id].text,fact:fixtureProof[b.id].fact,time:'00:14:22 UTC'}})},
    toFrame(proof.startMs+1000),join(root,'readback-spacing.png'));
  console.log(path);
}

function workerCount(){
  const n=Number(process.env.PINPOINT_RENDER_WORKERS??4);
  verify(Number.isInteger(n)&&n>=2&&n<=10,'PINPOINT_RENDER_WORKERS must be an integer from 2 to 10');
  return n;
}
async function benchmark(common, props, temp){
  // One identical 20 s continuous window: moving READ (with off-thread video),
  // the eye-level reason card and the larger animated guide in CHANGE.
  const read=props.beats.find(b=>b.id==='read');
  const change=props.beats.find(b=>b.id==='change');
  const lo=toFrame(read.startMs+read.ms-8000),hi=toFrame(change.startMs+7000)-1;
  let reference;
  for(const concurrency of [6,4,8]){
    const path=join(temp,`benchmark-${concurrency}.mp4`);
    const started=performance.now();
    await renderMedia({...common,outputLocation:path,concurrency,frameRange:[lo,hi],scale:1,crf:17});
    const seconds=(performance.now()-started)/1000;
    const checksum=run('ffmpeg',['-v','error','-i',path,'-map','0:v:0','-f','md5','-']).trim();
    reference??=checksum;
    console.log(JSON.stringify({workers:concurrency,frames:hi-lo+1,seconds:+seconds.toFixed(2),
      fps:+((hi-lo+1)/seconds).toFixed(2),framePixelsMatch:checksum===reference}));
  }
}

async function main(){
  verify(['preview','gallery','final-gallery','final-details','judge-details','final-draft','final','check','audio','benchmark','optics'].includes(mode),'usage: node scripts/render-live.mjs preview|gallery|final-gallery|final-details|judge-details|final-draft|final|check|audio|benchmark|optics [manifest]');
  const final=['final','final-gallery','final-details','judge-details','final-draft','check'].includes(mode);
  const manifestFile=resolve(process.argv[3]??join(film,'live-take.json'));
  if(mode==='audio'){verify(existsSync(manifestFile),'Missing narration manifest');audio(true,originalAnswer(),json(manifestFile));return;}
  if(final)verify(existsSync(manifestFile),'Final render blocked: missing reviewed live-take.json');
  const manifest=final?json(manifestFile):undefined;
  if(manifest?.claims){
    for(const c of Object.values(manifest.claims))c.resultId=evidenceRef(c.resultId);
    if(manifest.originalAnswer)manifest.originalAnswer.threadId=evidenceRef(manifest.originalAnswer.threadId);
  }
  const {takes,speech}=final?sourceTakes(manifest):{takes:{},speech:{}};
  const original=originalAnswer();
  if(final)verify(original&&manifest.originalAnswer?.sha256===original.sha256,'Missing or changed original-plan source; confirm the captured original locally');
  const {narrator,click}=audio(final,original,manifest);
  const props=compileEdit(final?'final':'preview',manifest,takes,{...narrator,...speech},final?click:undefined,original,final?readbacksOf(manifest,original):{});
  console.log(`${props.mode}: ${props.beats.length} beats / ${props.durationMs/1000} s`);
  if(mode==='check')return;
  mkdirSync(out,{recursive:true});
  const temp=mkdtempSync(join(out,'.pinpoint-live-build-'));
  let browser;
  try{
    const stage=mode==='optics'?{...props,beats:props.beats.concat(
      qaExtra(props.beats.find(b=>b.id==='steer')),qaRehearsal(props.beats.find(b=>b.id==='change')))}:props;
    const serveUrl=await bundle({entryPoint:entry,outDir:join(temp,'bundle'),publicDir:renderAssets(stage,temp,manifest),onProgress:()=>{}});
    browser=await openBrowser('chrome',{browserExecutable});
    const composition=await selectComposition({serveUrl,id:final?'PinpointLive':'PinpointLivePreview',inputProps:props,puppeteerInstance:browser});
    const common={serveUrl,composition,inputProps:props,puppeteerInstance:browser,codec:'h264',pixelFormat:'yuv420p'};
    if(mode==='gallery'||mode==='final-gallery'){
      await gallery(browser,serveUrl,composition,props,temp);
      if(mode==='gallery')await proofDesignGallery(browser,serveUrl,props,original);
    }
    else if(mode==='judge-details'){
      verify(props.edition==='judges','Judge details require the reviewed judge edition');
      const dir=join(out,`${stem}-final-stills`);mkdirSync(dir,{recursive:true});
      for(const id of ['hook','setup-access','setup-desk','setup-connect','setup-ready','reply','close']){
        const b=props.beats.find(b=>b.id===id);
        await renderStill({composition,serveUrl,inputProps:props,puppeteerInstance:browser,imageFormat:'png',
          frame:toFrame(b.startMs+(id==='close'?1200:Math.min(2200,b.ms-100))),output:join(dir,id+'.png')});
      }
    }
    else if(mode==='final-details'){
      const dir=join(out,`${stem}-final-stills`);mkdirSync(dir,{recursive:true});
      const gmail=props.beats.find(b=>b.id==='gmail-action');
      const voice=gmail.voices.find(v=>!v.src.startsWith('live-audio/'));
      verify(voice,'Missing actual Gmail voice for disclosure still');
      for(const [name,ms]of [['closing-disclosure',props.durationMs-4000],['gmail-send-not-shown',gmail.startMs+voice.atMs+2000]])
        await renderStill({composition,serveUrl,inputProps:props,puppeteerInstance:browser,imageFormat:'png',frame:toFrame(ms),output:join(dir,name+'.png')});
    }
    else if(mode==='benchmark')await benchmark(common,props,temp);
    else if(mode==='optics')await optics(common,props,temp);
    else{
      const raw=join(temp,'picture.mp4');
      let last=-1;
      await renderMedia({...common,outputLocation:raw,concurrency:workerCount(),scale:mode==='final'?1:.5,crf:mode==='final'?17:23,
        ...(mode==='final-draft'&&props.edition==='judges'?{frameRange:[0,toFrame(props.beats.find(b=>b.id==='read').startMs)-1]}:{}),
        onProgress:({progress})=>{const slot=Math.floor(progress*10);if(slot!==last){last=slot;console.log(`Render ${slot*10}%`);}}});
      const dest=join(out,mode==='final-draft'?`${stem}-draft.mp4`:final?`${stem}.mp4`:`${stem}-preview.mp4`);
      const mixed=join(temp,'mixed.mp4');
      measuredMaster(raw,mixed);
      renameSync(mixed,dest);
      if(mode==='final')finalRenderEvidence(props,takes,original,manifest,manifestFile,dest);
      console.log(dest);
    }
  }finally{
    try{if(browser)await browser.close({silent:true});}
    finally{rmSync(temp,{recursive:true,force:true});}
  }
}
main().catch(e=>{console.error(e instanceof Error?e.message:'Film task failed');process.exitCode=1;});
