import React from 'react';
import {Composition, registerRoot} from 'remotion';
import {fps, requiredDisclosure, storyFor, type FilmProps} from './data.ts';
import {checkLayout, compileEdit, toFrame} from './edit.ts';
import {PinpointLive} from './Film.tsx';

const preview=compileEdit('preview');
// Do not register a renderable final composition by default.
const blocked:FilmProps={mode:'final',beats:[],durationMs:171000};
function Root(){
  return <>
    <Composition id="PinpointLivePreview" component={PinpointLive} width={1920} height={1080} fps={fps}
      durationInFrames={toFrame(preview.durationMs)} defaultProps={preview} calculateMetadata={({props})=>{
        if(props.mode!=='preview')throw new Error('Final props require PinpointLive');
        checkLayout(props); return {durationInFrames:toFrame(props.durationMs)};
      }}/>
    <Composition id="PinpointLive" component={PinpointLive} width={1920} height={1080} fps={fps}
      durationInFrames={toFrame(blocked.durationMs)} defaultProps={blocked} calculateMetadata={({props})=>{
        if (props.mode!=='final'||!props.checked||!props.endReceipt||props.voiceDisclosure!==requiredDisclosure||
          props.beats.map(b=>b.id).join(',')!==storyFor(props.edition).map(b=>b.id).join(',')||
          /\b(placeholder|samples?|not live|simulated actions?)\b/i.test(JSON.stringify(props))) {
          throw new Error('Final render blocked: run scripts/render-live.mjs final with reviewed evidence.');
        }
        checkLayout(props); return {durationInFrames:toFrame(props.durationMs)};
      }}/>
  </>;
}
registerRoot(Root);
