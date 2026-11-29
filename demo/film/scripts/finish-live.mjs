#!/usr/bin/env node
// Package a checked local final. Does not publish or alter the website video.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,renameSync,statSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkEightBit420} from './media-format.mjs';

const film=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const out=resolve(film,'../out');
const stem=process.env.PINPOINT_FILM_STEM??'pinpoint-live';
assert.ok(/^pinpoint-[a-z0-9-]+$/.test(stem),'Invalid film output stem');
const movie=join(out,`${stem}.mp4`);
const renderEvidence=join(out,`${stem}-render-evidence.json`);
const manifest=resolve(process.argv[2]??join(film,'live-take.json'));
const run=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',maxBuffer:64*1024*1024});
const hash=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const json=p=>JSON.parse(readFileSync(p,'utf8'));
assert.ok(existsSync(movie)&&existsSync(renderEvidence),'Render the checked final film before packaging; no deliverable was changed.');
const evidence=json(renderEvidence);
assert.equal(evidence.mode,'final');
assert.ok(evidence.durationMs>=160000&&evidence.durationMs<180000,'Final duration is outside the approved cut.');
assert.equal(hash(movie),evidence.movieSha256,'Movie changed after its reviewed final render.');
assert.equal(hash(manifest),evidence.manifestSha256,'Live-take manifest changed after final render.');
assert.equal(evidence.nativeCaptureReview?.releaseCode,true);
assert.equal(evidence.nativeCaptureReview?.privacyAndClaimsReviewed,true);
assert.ok(evidence.voiceDisclosure&&Array.isArray(evidence.captions));

function checkMovie(p,width=1920,height=1080){
  const info=JSON.parse(run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',p]));
  const v=info.streams.find(s=>s.codec_type==='video'),a=info.streams.find(s=>s.codec_type==='audio');
  assert.ok(v&&a,'Video or narration is missing.');
  assert.equal(v.codec_name,'h264');assert.equal(v.width,width);assert.equal(v.height,height);
  checkEightBit420(v);assert.equal(v.r_frame_rate,'30/1');
  assert.equal(Number(v.nb_frames),evidence.frames);assert.equal(a.codec_name,'aac');
  assert.ok(Math.abs(Number(info.format.duration)-evidence.durationMs/1000)<.12,'Final media duration differs from the checked edit.');
  run('ffmpeg',['-v','error','-xerror','-i',p,'-map','0:v:0','-map','0:a:0','-f','null','-']);
  return info;
}
const metadata=checkMovie(movie);
const web=join(out,`${stem}-web.mp4`),stage=join(out,`${stem}-web.pending.mp4`);
// Public/submission delivery remains 1080p for native-text reading quality.
run('ffmpeg',['-y','-v','error','-i',movie,'-map','0:v:0','-map','0:a:0','-c:v','libx264',
  '-preset','fast','-crf','24','-pix_fmt','yuv420p','-c:a','aac','-b:a','128k','-movflags','+faststart',stage]);
const webMetadata=checkMovie(stage);renameSync(stage,web);
const inline=join(out,`${stem}-inline.mp4`),inlineStage=join(out,`${stem}-inline.pending.mp4`);
// T3 self-contained pages are limited to 25 MiB, including base64 overhead.
// Keep the reviewed 1080p master untouched. The smaller player copy is 720p,
// same frame count/timing and audio. Bounded compression retries prevent a
// later capture from silently producing an undeliverable HTML page.
let inlineCrf;
for(const crf of [23,25,27]){
  run('ffmpeg',['-y','-v','error','-i',movie,'-map','0:v:0','-map','0:a:0','-vf','scale=1280:720:flags=lanczos',
    '-c:v','libx264','-preset','fast','-crf',String(crf),'-pix_fmt','yuv420p','-c:a','aac','-b:a','128k','-movflags','+faststart',inlineStage]);
  if(statSync(inlineStage).size<=18*1024*1024){inlineCrf=crf;break;}
}
assert.ok(inlineCrf,'Smaller video still exceeds the safe inline player size after bounded attempts.');
const inlineMetadata=checkMovie(inlineStage,1280,720);renameSync(inlineStage,inline);
const poster=join(out,`${stem}-poster.jpg`);
const posterStage=join(out,`${stem}-poster.pending.jpg`);
run('ffmpeg',['-y','-v','error','-ss',String(evidence.durationMs/1000-5),'-i',movie,'-frames:v','1','-q:v','3',posterStage]);
renameSync(posterStage,poster);

const clock=(ms,separator)=>{
  const n=Math.round(ms),h=Math.floor(n/3600000),m=Math.floor(n/60000)%60,s=Math.floor(n/1000)%60;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}${separator}${String(n%1000).padStart(3,'0')}`;
};
const wrap=text=>{
  const rows=[''];for(const word of text.trim().split(/\s+/u)){
    const last=rows.length-1;
    if(rows[last]&&rows[last].length+1+word.length>46)rows.push(word);
    else rows[last]+=(rows[last]?' ':'')+word;
  }return rows.join('\n');
};
for(const [i,c]of evidence.captions.entries()){
  assert.ok(typeof c.text==='string'&&c.text.trim());
  assert.ok(c.startMs>=0&&c.endMs>c.startMs&&c.endMs<=evidence.durationMs);
  assert.ok(!i||c.startMs>=evidence.captions[i-1].endMs,'Measured speech captions overlap.');
}
const srt=evidence.captions.map((c,i)=>`${i+1}\n${clock(c.startMs,',')} --> ${clock(c.endMs,',')}\n${wrap(c.text)}\n`).join('\n');
const vtt='WEBVTT\n\n'+evidence.captions.map(c=>`${clock(c.startMs,'.')} --> ${clock(c.endMs,'.')}\n${wrap(c.text)}\n`).join('\n');
writeFileSync(join(out,`${stem}.srt`),srt);writeFileSync(join(out,`${stem}.vtt`),vtt);
const uri=(p,mime)=>`data:${mime};base64,${readFileSync(p).toString('base64')}`;
const player=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pinpoint live working demo</title><style>html,body{margin:0;padding:0}video{display:block;width:100%;aspect-ratio:16/9;border-radius:var(--radius,12px);background:var(--card)}</style><video controls playsinline preload="metadata" aria-label="Pinpoint working demo: reading and steering a real T3 agent through the Even Hub simulator, with real Notion and self-only Gmail actions" poster="${uri(poster,'image/jpeg')}" src="${uri(inline,'video/mp4')}"><track kind="captions" label="English" srclang="en" src="data:text/vtt;base64,${Buffer.from(vtt).toString('base64')}">Open ${stem}.mp4 in a video player.</video><script>const v=document.querySelector('video');v.addEventListener('loadedmetadata',()=>console.info(JSON.stringify({videoReady:true,duration:v.duration,width:v.videoWidth,height:v.videoHeight})));v.addEventListener('error',()=>console.error('Video load error: '+v.error?.code));</script></html>\n`;
assert.ok(Buffer.byteLength(player)<25*1024*1024,'Self-contained player exceeds T3’s 25 MiB page limit.');
writeFileSync(join(out,`${stem}-player.html`),player);
writeFileSync(join(out,`${stem}-delivery-evidence.json`),JSON.stringify({
  createdAt:new Date().toISOString(),movie,web,inline,poster,durationMs:evidence.durationMs,frames:evidence.frames,
  sha256:hash(movie),webSha256:hash(web),inlineSha256:hash(inline),posterSha256:hash(poster),manifestSha256:evidence.manifestSha256,
  metadata,webMetadata,inlineMetadata,webCrf:24,inlineCrf,inlinePlayerLimitBytes:25*1024*1024,inlinePlayerBytes:Buffer.byteLength(player),
  fullVideoAndAudioDecode:'passed for full-quality, 1080p optimized and 720p inline exports',
  subtitleSidecars:'Measured narration and exact verified prepared speech; SRT and VTT sidecars, optional English player track.',
  subtitleCues:evidence.captions.length,sourceBoundary:evidence.sourceBoundary,
},null,2)+'\n',{mode:0o600});
console.log(`Ready: ${movie}`);console.log(`Smaller copy: ${web}`);
console.log(`720p inline copy: ${inline}`);
console.log(`Self-contained player: ${join(out,`${stem}-player.html`)}`);
