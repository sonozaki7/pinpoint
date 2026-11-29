import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {nativeDisplayOnBlack} from './native-display.mjs';

function encodeDecode(rgba){
  const dir=mkdtempSync(join(tmpdir(),'pinpoint-native-pixels-'));
  try{
    const video=join(dir,'native.mp4');
    execFileSync('ffmpeg',['-v','error','-f','rawvideo','-pixel_format','rgba','-video_size','16x16',
      '-framerate','30','-i','pipe:0','-vf',`${nativeDisplayOnBlack},fps=30:round=near`,
      '-frames:v','1','-c:v','libx264rgb','-crf','0','-preset','fast','-pix_fmt','rgb24',video],{input:rgba});
    return execFileSync('ffmpeg',['-v','error','-i',video,'-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
  }finally{rmSync(dir,{recursive:true,force:true});}
}

test('native lossless video composites every green glyph alpha level onto black exactly',()=>{
  const rgba=Buffer.alloc(16*16*4), expected=Buffer.alloc(16*16*3);
  for(let a=0;a<256;a++){
    rgba.set([0,255,0,a],a*4);
    expected.set([0,a,0],a*3);
  }
  const actual=encodeDecode(rgba);
  assert.deepEqual(actual,expected);
  assert.deepEqual([...actual.subarray(0,3)],[0,0,0]);
  assert.deepEqual([...actual.subarray(-3)],[0,255,0]);
});

test('flattening preserves opaque native RGB and hides all transparent RGB',()=>{
  const rgba=Buffer.alloc(16*16*4), expected=Buffer.alloc(16*16*3);
  for(let i=0;i<256;i++){
    const rgb=[i,255-i,(i*37)%256], alpha=i%2?255:0;
    rgba.set([...rgb,alpha],i*4);
    expected.set(alpha?rgb:[0,0,0],i*3);
  }
  assert.deepEqual(encodeDecode(rgba),expected);
});
