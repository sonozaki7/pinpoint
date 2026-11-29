// Read-only compatibility check against current recorder files, not generated
// fixtures. It does not post, send, stage a take, or modify any raw capture.
import assert from 'node:assert/strict';
import {existsSync, readFileSync, readdirSync, statSync} from 'node:fs';
import {dirname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {adaptRecorderV1, hasTestMicrophoneProof} from '../src/pinpoint-live/timeline.ts';
import {parseReadback} from '../src/pinpoint-live/readback.ts';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../out/live');
const json=p=>JSON.parse(readFileSync(p,'utf8'));
const proof=json(join(root,'verified-rehearsal.json'));
const path=resolve(proof.timeline);
assert.ok(path.startsWith(root+sep));
const raw=json(path);
assert.equal(raw.result,'passed');
assert.match(raw.chapter,/rehearsal/);
assert.throws(()=>adaptRecorderV1(raw,p=>p),/non-rehearsal/);
const preview=adaptRecorderV1(raw,p=>'preview-native/'+p,{rehearsalPreview:true});
const voice=preview.timeline.events.find(e=>e.kind==='voice');
assert.ok(hasTestMicrophoneProof(voice?.voiceProof));
for(const step of [preview.frames[0],preview.frames.at(-1)]){
  const png=readFileSync(join(dirname(path),step.file));
  assert.equal(png.readUInt32BE(16),576); assert.equal(png.readUInt32BE(20),288);
}
const probe=readdirSync(root).filter(d=>d.startsWith('readback-check-'))
  .map(d=>join(root,d,'readbacks')).filter(d=>existsSync(join(d,'gmail-before.json'))&&existsSync(join(d,'notion-before.json')))
  .sort((a,b)=>statSync(b).mtimeMs-statSync(a).mtimeMs)[0];
assert.ok(probe,'No independent before-action provider readback probe found');
for(const shot of ['notion-before','gmail-before']){
  const record=parseReadback(json(join(probe,shot+'.json')));
  assert.equal(record.shot,shot);
  assert.ok(record.evidence.independent&&record.evidence.verified);
}
if(existsSync(join(probe,'throwaway-answer-read-only.json'))){
  assert.throws(()=>parseReadback(json(join(probe,'throwaway-answer-read-only.json'))),/exact claim|exact proof/);
}
console.log(JSON.stringify({rehearsal:raw.chapter,nativeFrames:preview.frames.length,eventCount:preview.timeline.events.length,
  verifiedTestMicrophone:hasTestMicrophoneProof(voice?.voiceProof),rehearsalBlockedInFinal:true,
  readbacks:['notion-before','gmail-before'],throwawayNotFilmProof:true},null,2));
