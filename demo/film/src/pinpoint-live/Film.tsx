import React from 'react';
import '@fontsource-variable/inter';
import {AbsoluteFill, Audio, Easing, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame} from 'remotion';
import {APP_NAME, appTileSvg} from '../../../../shared/icons.ts';
import {boxes, chapters, disclosureLines, disclosureStartMs, fps, type FilmProps, type Guide, type Rect, type ResolvedBeat} from './data.ts';
import {toFrame} from './edit.ts';
import {approximateWordCount} from './material.ts';

const mint='#a5ffbc', chalk='#f1f6f0', mute='#b1c1b6', dark='#0d1612';
const rect=({x,y,w,h}:Rect):React.CSSProperties=>({position:'absolute',left:x,top:y,width:w,height:h});
const row:React.CSSProperties={display:'flex',alignItems:'center',gap:16};
const type:React.CSSProperties={fontFamily:'Inter Variable, system-ui, sans-serif',color:chalk};
const mono:React.CSSProperties={fontFamily:'monospace',fontVariantNumeric:'tabular-nums',letterSpacing:2};
const ease=Easing.bezier(.2,.67,.19,1);
const clamp={extrapolateLeft:'clamp',extrapolateRight:'clamp'} as const;

// Original, generic lens rim. It sits in the photographic field, never on
// top of either the captured display or the annotations.
function Lens(){
  const frame='M30 262 Q43 103 229 96 C615 57 1315 55 1690 94 Q1860 108 1890 279 L1879 786 Q1867 951 1692 985 C1200 1024 667 1025 232 983 Q54 960 39 800 Z';
  return <svg width="1920" height="1080" viewBox="0 0 1920 1080" aria-hidden="true" style={{position:'absolute',inset:0,filter:'blur(4px)'}}>
    <path d={`M0 0H1920V1080H0Z ${frame}`} fill="#101d18" fillRule="evenodd" opacity=".18"/>
    <path d={frame} fill="none" stroke="#131e19" strokeWidth="24" opacity=".36"/>
    <path d={frame} fill="none" stroke="#d9e6df" strokeWidth="5" opacity=".25"/>
    <path d="M33 260Q48 113 229 96 M1690 94Q1860 108 1890 279" fill="none" stroke="#ecf6ed" strokeWidth="11" opacity=".18"/>
  </svg>;
}

function Ground({beat,before=false}:{beat:ResolvedBeat;before?:boolean}){
  const f=useCurrentFrame();
  const outdoor=beat.id==='hook'||beat.id==='close'||(!before&&(beat.chapter==='Read'||beat.chapter==='Reply'))
    ?'walk-street':'walk-crossing';
  const photo=beat.service==='notion'||beat.service==='gmail'?'cafe':outdoor;
  const reading=beat.id==='read';
  const hasHud=beat.view==='display';
  const walk=f/30+(before?0:beat.startMs/1000);
  // The photograph remains recognizable; motion is an editorial nudge, not a
  // claim that we filmed the take outdoors. No aerial view.
  const x=5*Math.sin(walk*Math.PI*.82)+Math.min(14,walk*.5);
  const y=3*Math.sin(walk*Math.PI*1.64);
  const scale=1.056+Math.min(.035,walk*.002);
  const shade=hasHud&&!before
    ? (reading
      ?'radial-gradient(ellipse 65% 65% at 47% 45%,rgba(12,24,19,.78) 37%,rgba(12,24,19,.70) 61%,rgba(12,24,19,.36) 84%,transparent 100%)'
      :'radial-gradient(ellipse 54% 56% at 35% 41%,rgba(13,24,19,.79) 34%,rgba(13,24,19,.67) 60%,rgba(13,24,19,.28) 84%,transparent 100%)')
    :hasHud ? reading
    ?'radial-gradient(ellipse 52% 52% at 41% 41%, rgba(13,25,20,.69) 37%,rgba(13,25,20,.54) 59%,rgba(13,25,20,.19) 82%,transparent 100%)'
    :'radial-gradient(ellipse 45% 50% at 36% 40%, rgba(13,24,19,.68) 35%,rgba(13,24,19,.54) 58%,rgba(13,24,19,.18) 84%,transparent 100%)'
    :'linear-gradient(90deg,rgba(13,26,22,.79),rgba(13,26,22,.52) 42%,transparent 86%)';
  return <AbsoluteFill style={{backgroundColor:dark,overflow:'hidden'}}>
    <Img src={staticFile(`stills/final/${photo}.jpg`)} style={{width:'100%',height:'100%',objectFit:'cover',
      objectPosition:photo==='walk-crossing'?'center 92%':'center 65%',
      filter:hasHud?(before?'blur(1.4px)':'blur(5px)'):undefined,
      transform:`translate(${x}px,${y}px) scale(${scale})`}}/>
    <Lens/>
    <AbsoluteFill style={{background:`linear-gradient(0deg,rgba(12,25,19,.77),transparent 30%), linear-gradient(180deg,rgba(12,25,19,.38),transparent 22%), ${shade}`}}/>
  </AbsoluteFill>;
}

function Ring({guide,f}:{guide:Guide;f:number}){
  const peak=toFrame(guide.atMs), start=toFrame(guide.startMs), end=toFrame(guide.stopMs);
  const near=interpolate(f,[start,peak,peak+13,end],[0,1,.45,0],clamp);
  const pulse=(delay:number)=>Math.max(0,1-Math.abs(f-peak-delay)/6);
  const swipe=guide.gesture==='up'||guide.gesture==='down';
  const dy=swipe?(guide.gesture==='up'?-28:28)*near:-13*near;
  const thumbX=(swipe?-10:-12)*near;
  const green='#b6ffbf';
  return <div style={{...rect(boxes.guide),display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',
    borderRadius:38,border:'1px solid #e0ffeb43',background:'linear-gradient(145deg,#172d23d9,#0b1a14cf)',
    boxShadow:'0 14px 48px #16251a4a',gap:10}}>
    <svg width="338" height="255" viewBox="0 0 242 184" fill="none" aria-hidden="true">
      {guide.gesture==='voice'? <g stroke={green} strokeWidth="5" strokeLinecap="round">
        <rect x="102" y="31" width="38" height="66" rx="19" fill="#234836"/>
        <path d="M88 77v11a33 33 0 0 0 66 0V77m-33 45v20m-19 0h38"/>
        {[[-64,10],[-45,25],[45,25],[64,10]].map(([x,amplitude],i)=>{
          const wave=amplitude*(.63+.35*Math.sin((f-start)*.52+i*.9));
          return <path key={i} d={`M${121+x} ${86-wave}v${2*wave}`} opacity={.53+.47*near}/>;
        })}
      </g>:<>
        {/* Pointed index finger, wider at the knuckle; contrasting band wraps it. */}
        <path d="M28 82c0-14 14-24 31-22l94 7c23 1 43 12 64 23l7 14-16 24-53-14-91-11c-20-2-36-7-36-21Z"
          fill="#d1dccd" stroke="#233d2c" strokeWidth="3.2"/>
        <path d="M36 80c2-10 9-15 19-14l15 2v19l-18-1c-8-1-13-3-16-6Z" fill="#e8eee3" stroke="#789183" strokeWidth="2"/>
        <path d="M81 71l1 11m11-10 1 11m59-7-1 15m10-13-1 15" stroke="#819a8b" strokeWidth="2.2" strokeLinecap="round"/>
        <path d="M104 60q11-11 32 2l-4 51q-17 9-33-4Z" fill="#233e31" stroke="#e2eee2" strokeWidth="3.4"/>
        <path d="M104 67q10-7 29 2m-27 34q10 7 22 3" stroke="#a2c7ae" strokeWidth="3" strokeLinecap="round"/>
        <path d="M112 76q7-2 14 2" stroke={green} strokeWidth="5.2" strokeLinecap="round"/>
        {/* Thumb starts below the index and moves toward the ring band. */}
        <g transform={`translate(${thumbX} ${dy})`}>
          <path d="M218 160c-21-2-45-7-58-20l-31-20c-15-10-18-22-12-31 5-8 12-9 22-5l36 22 33 12 17 18Z"
            fill="#b6cbbb" stroke="#203a2d" strokeWidth="3.2"/>
          <path d="M123 89c3-4 9-3 15 1l9 6-8 12-11-7c-6-4-8-7-5-12Z" fill="#e8eee3" stroke="#789183" strokeWidth="2"/>
          <path d="M164 109l-8 11m15-7-8 10" stroke="#879f91" strokeWidth="2.2" strokeLinecap="round"/>
        </g>
        {swipe?<path d={guide.gesture==='up'?'M83 55V22m-11 11 11-11 11 11':'M83 21v34m-11-11 11 11 11-11'}
          stroke={green} strokeWidth="5" strokeLinecap="round" strokeLinejoin="round"/>:
        guide.gesture==='hold'?<g>
          <circle cx="119" cy="28" r="13" fill="#284c38" stroke={green} strokeWidth="3"/>
          <circle cx="119" cy="28" r={11*Math.max(.12,near)} fill={green}/>
        </g>:<>
          {[0,...(guide.gesture==='double'?[8]:[])].map(delay=><circle key={delay} cx="119" cy="29"
            r={guide.gesture==='double'?11+8*(1-pulse(delay)):10+8*(1-pulse(delay))}
            stroke={green} strokeWidth="4" opacity={.14+.86*pulse(delay)}/>)}
          <circle cx="119" cy="29" r="4" fill={green}/>
        </>}
      </>}
    </svg>
    <div style={{fontSize:57,color:green,fontWeight:750,lineHeight:1.05,letterSpacing:-2}}>{guide.label}</div>
    <div style={{fontSize:guide.result.length>18?35:41,color:chalk,fontWeight:650,marginTop:4,letterSpacing:-1,
      whiteSpace:'nowrap',textAlign:'center'}}>→ {guide.result}</div>
  </div>;
}

function Hud({beat,frame,before=false,hideHud=false,preview=false,suppressAuto=false}:{
  beat:ResolvedBeat;frame:number;before?:boolean;hideHud?:boolean;preview?:boolean;suppressAuto?:boolean;
}){
  const source=beat.capture!;
  const read=beat.id==='read';
  const hud=read?(before?{x:174,y:128,w:1440,h:720}:boxes.readHud):boxes.hud;
  const photo=source.pageStills?.filter(s=>frame>=toFrame(s.atMs)).at(-1)?.path??source.path;
  const opticalScale=hud.w/576;
  const mediaStyle:React.CSSProperties={width:'100%',height:'100%',objectFit:'fill',imageRendering:'pixelated'};
  const guide=beat.guides.find(g=>frame>=toFrame(g.startMs)&&frame<toFrame(g.stopMs));
  const focus=beat.readFocus;
  const focusOn=!guide&&focus&&frame>=toFrame(focus.atMs)&&frame<toFrame(focus.untilMs);
  return <>
    {!before&&!hideHud&&<svg width={0} height={0} aria-hidden="true" style={{position:'absolute'}}>
      <defs>
        {/* A soft optical halo from the entire image. Core pixels are not
            replaced or sharpened; a black pixel field stays black. */}
        <filter id="g2-optical-halo" colorInterpolationFilters="sRGB">
          <feGaussianBlur in="SourceGraphic" stdDeviation={1.65} result="diffusion"/>
          <feComponentTransfer in="diffusion" result="soft">
            <feFuncR type="linear" slope={.58}/><feFuncG type="linear" slope={.58}/><feFuncB type="linear" slope={.58}/>
          </feComponentTransfer>
          <feBlend in="SourceGraphic" in2="soft" mode="screen"/>
        </filter>
      </defs>
    </svg>}
    {!hideHud&&<div style={{...rect(hud),mixBlendMode:'screen',filter:before?undefined:'url(#g2-optical-halo)'}}>
      {source.type==='image'?<Img src={staticFile(photo)} style={mediaStyle}/>:
        source.cuts?source.cuts.map((cut,i)=>{
          const at=source.cuts!.slice(0,i).reduce((sum,s)=>sum+s.ms,0);
          return <Sequence key={i} from={toFrame(at)} durationInFrames={toFrame(at+cut.ms)-toFrame(at)}>
            <OffthreadVideo src={staticFile(source.path)} trimBefore={toFrame(cut.startMs)} muted style={mediaStyle}/>
          </Sequence>;
        }):<OffthreadVideo src={staticFile(source.path)} trimBefore={toFrame(source.startMs)} muted style={mediaStyle}/>}
    </div>}
    {focusOn&&<div style={{position:'absolute',
      left:hud.x-26,top:hud.y+opticalScale*focus.rect.y,height:focus.rect.h*opticalScale,
      width:11,borderRadius:8,background:mint,boxShadow:'0 0 18px #82fda16d'}}/>}
    {guide&&<Ring guide={guide} f={frame}/>}
    {beat.autoRead&&!suppressAuto&&frame>=toFrame(beat.autoReadAtMs??0)&&<div style={{...rect(read?(before?{x:1280,y:864,w:540,h:52}:boxes.readMode):boxes.focusNote),fontSize:31,color:mute,fontWeight:580,...row,justifyContent:read?'flex-end':'flex-start'}}>
      <span style={{width:9,height:9,background:mint,borderRadius:9,display:'inline-block'}}/>
      {preview?'Reading layout':'Hands-free · Reading'}
    </div>}
  </>;
}

function Readback({beat}:{beat:ResolvedBeat}){
  const card=beat.readback!;
  const full=card.fullAnswer;
  return <>
    <AbsoluteFill style={{background:'radial-gradient(ellipse at 3% 15%,#172c22 0%,#101c17 50%,#0d1713 100%)'}}/>
    {full ? <div style={{...rect(boxes.answer),fontSize:20,lineHeight:1.17,fontWeight:470,color:'#e4ede5',whiteSpace:'pre-line'}}>
      {card.text.split(/\n\s*\n/).map((para,i)=><div key={i} style={{marginBottom:4}}>{para}</div>)}
    </div> : <div style={{...rect({...boxes.proof,h:530}),display:'flex',alignItems:'center'}}>
      <div style={{width:1480,marginLeft:14}}>
        {card.excerpt&&<div style={{...mono,fontSize:30,color:mint,marginBottom:22}}>EXCERPT</div>}
        <div style={{fontSize:card.text.length>105?63:80,lineHeight:1.12,letterSpacing:card.text.length>105?-1.5:-2.9,
          whiteSpace:'pre-wrap',overflowWrap:'break-word',fontWeight:625}}>{card.text}</div>
      </div>
    </div>}
    <div style={{...rect(full?boxes.proofFact:boxes.readbackFact),...row,fontSize:full?27:33,color:mint,fontWeight:625}}>
      {card.fact}
    </div>
  </>;
}

function Proof({beat,frame,preview}:{beat:ResolvedBeat;frame:number;preview:boolean}){
  const source=beat.capture;
  if(beat.readback)return <Readback beat={beat}/>;
  if(preview&&beat.proofFixtureText)return <div style={{...rect(boxes.proof),display:'grid',placeItems:'center',borderRadius:22,border:'1px solid #4a6555',background:'#15251d'}}>
    <div style={{maxWidth:1200,textAlign:'center'}}>
      <div style={{...mono,fontSize:28,letterSpacing:2,color:mint}}>SCREEN RECORDING SLOT · TEST TEXT</div>
      <div style={{fontSize:66,fontWeight:680,marginTop:27,lineHeight:1.12}}>{beat.proofFixtureText}</div>
    </div>
  </div>;
  if(preview&&beat.previewPlan?.length)return <div style={{...rect(boxes.proof),overflow:'hidden',background:'#16231d',
    border:'1px solid #73987c5c',borderRadius:22,padding:'32px 63px 30px',boxSizing:'border-box'}}>
    <div style={{...mono,color:mint,fontSize:28,marginBottom:24}}>RELEASE PLAN EXCERPTS · LAYOUT REHEARSAL</div>
    {beat.previewPlan.map((text,i)=><div key={i} style={{fontSize:31,lineHeight:1.53,maxWidth:1490,
      color:i===0?chalk:'#c4d5c8',marginBottom:17}}>{text}</div>)}
  </div>;
  if(preview||!source)return <div style={{...rect(boxes.proof),display:'grid',placeItems:'center',background:'#141f19',border:'1px solid #405446',borderRadius:26}}>
    <div style={{maxWidth:1200,textAlign:'center'}}>
      <div style={{...mono,fontSize:29,color:mint}}>CAPTURE GOES HERE</div>
      <p style={{fontSize:58,letterSpacing:-2.7,margin:'24px 0 0',fontWeight:680}}>
        {beat.id==='long-plan'?'Full answer + actual word count':previewFocus[beat.id]}
      </p>
    </div>
  </div>;
  const {w,h}=boxes.proof, {width,height}=source;
  const fit=Math.min(w/width,h/height);
  const r=source.focus??{x:0,y:0,w:width,h:height};
  const goal=Math.max(fit,Math.min(w*.91/r.w,h*.70/r.h,fit*3.8));
  const zoomStart=toFrame(source.focusAfterMs??(beat.id==='long-plan'?1500:250));
  const zoom=interpolate(frame,[zoomStart,zoomStart+34],[0,1],{...clamp,easing:ease});
  const scale=fit+(goal-fit)*zoom;
  const bounded=(offset:number,dimension:number,viewport:number)=>
    dimension<=viewport?(viewport-dimension)/2:Math.max(viewport-dimension,Math.min(0,offset));
  const x=w/2-(width/2+(r.x+r.w/2-width/2)*zoom)*scale;
  const y=h/2-(height/2+(r.y+r.h/2-height/2)*zoom)*scale;
  const css:React.CSSProperties={position:'absolute',width:width*scale,height:height*scale,left:bounded(x,width*scale,w),top:bounded(y,height*scale,h)};
  return <div style={{...rect(boxes.proof),background:'#0a100d',overflow:'hidden',borderRadius:20}}>
    {source.type==='image'?<Img src={staticFile(source.path)} style={css}/>:
      <OffthreadVideo src={staticFile(source.path)} trimBefore={toFrame(source.startMs)} muted style={css}/>}
  </div>;
}

const previewFocus:Record<string,string>={
  'change-proof':'The note in the original thread',revision:'The revised line',
  started:'The moment the agent starts','steer-proof':'The instruction in the active run','reply-proof':'The posted reply',
  'notion-before':'The original paragraph','notion-after':'The posted comment','gmail-before':'The original sentence','gmail-after':'The changed sentence in Sent',
};

function Title({beat,receipt}:{beat:ResolvedBeat;receipt?:string}){
  const f=useCurrentFrame();
  const close=beat.view==='close';
  if (close&&receipt&&f<toFrame(disclosureStartMs)) return <div style={{position:'absolute',left:102,top:308,width:1650,
    fontSize:64,lineHeight:1.25,fontWeight:690,letterSpacing:-2.2}}>
    {receipt.split(' · ').map((line)=><div key={line} style={{marginBottom:12}}>{line}</div>)}
  </div>;
  return <div style={{position:'absolute',left:102,top:close?340:beat.chapter?302:315,width:1640,textShadow:'0 4px 30px #0c1b14b0',
    transform:`translateY(${interpolate(f,[0,16],[11,0],{...clamp,easing:ease})}px)`}}>
    {!beat.chapter&&<div style={{...mono,fontSize:29,color:mint,marginBottom:27}}>PINPOINT / 1.2</div>}
    <div style={{fontSize:close?112:beat.chapter?85:119,letterSpacing:close?-7:-8,lineHeight:1.01,fontWeight:710,
      maxWidth:close?1530:beat.chapter?1160:1170,textWrap:'balance'}}>{beat.heading}</div>
  </div>;
}

function Setup({beat,frame}:{beat:ResolvedBeat;frame:number}){
  if(beat.capture)return <Proof beat={beat} frame={frame} preview={false}/>;
  return <>
    <Title beat={beat}/>
    {beat.setupCommand&&<div style={{position:'absolute',left:106,top:638,...mono,fontSize:53,color:mint,letterSpacing:0,whiteSpace:'pre-line',lineHeight:1.25}}>{beat.setupCommand}</div>}
    {beat.setupText&&<div style={{position:'absolute',left:106,top:648,width:1550,fontSize:43,color:chalk,fontWeight:550}}>{beat.setupText}</div>}
  </>;
}

function Shot({beat,film}:{beat:ResolvedBeat;film:FilmProps}){
  const frame=useCurrentFrame();
  const preview=film.mode==='preview';
  const before=film.opticsQA?.look==='before';
  const display=beat.view==='display', proof=beat.view==='proof',setup=beat.view==='setup', read=beat.id==='read';
  const wait=beat.waits.find(w=>frame>=toFrame(w.atMs)&&frame<toFrame(w.atMs+w.ms));
  return <AbsoluteFill style={{...type,background:dark,isolation:'isolate'}}>
    {!proof&&<Ground beat={beat} before={before}/>}
    {beat.capture&&display&&<Hud beat={beat} frame={frame} before={before} hideHud={film.opticsQA?.hideHud} preview={preview} suppressAuto={read&&!!wait}/>}
    {proof&&<Proof beat={beat} frame={frame} preview={preview}/>}
    {setup&&<Setup beat={beat} frame={frame}/>}
    {!proof&&!display&&!setup&&<Title beat={beat} receipt={film.endReceipt}/>}
    <div style={{...rect(read?(before?{x:96,y:48,w:1728,h:70}:boxes.readHead):boxes.head),...row,justifyContent:'space-between',fontSize:34,fontWeight:650,textShadow:'0 2px 10px #101a13'}}>
      <div style={row}>
        {setup&&<span style={{color:mint}}>{beat.capture?'Captured connection state':'Setup instructions'} · {beat.setupStep} / 3</span>}
        {beat.service&&<span style={row} dangerouslySetInnerHTML={{__html:appTileSvg(beat.service,42)}}/>}
        {proof&&beat.service&&beat.readback&&
          (beat.readback.fullAnswer?`Codex's answer · read from T3 Code`:`Read back from ${APP_NAME[beat.service]} · ${beat.readback.time}`)}
        {proof&&beat.service&&!beat.readback&&(!preview?`Live in ${APP_NAME[beat.service]}`:APP_NAME[beat.service])}
        {!preview&&display&&<span style={{color:'#d4fdd9',background:'#11291ebd',padding:'7px 14px',borderRadius:9}}>Live · Even Hub simulator</span>}
        {preview&&display&&<span style={{color:chalk,background:'#13271eb3',padding:'7px 14px',borderRadius:9}}>Glasses layout rehearsal</span>}
        {beat.wordCount&&<span style={{fontSize:29,color:mute}}> / about {approximateWordCount(beat.wordCount)} words</span>}
        {beat.readback?.fullAnswer&&beat.readback.time&&<span style={{fontSize:26,color:mute}}> · {beat.readback.time}</span>}
      </div>
      {preview&&<span style={{...mono,color:'#ffda9c',fontSize:28,background:'#2e261b',padding:'9px 15px',borderRadius:8}}>
        PLACEHOLDER
      </span>}
    </div>
    {beat.chapter&&<div style={{...rect(read?(before?{x:92,y:864,w:1170,h:52}:boxes.readChapters):boxes.chapters),...row,fontSize:36,gap:23,letterSpacing:-.45,textShadow:'0 2px 12px #0b1911'}}>
      {chapters.map((chapter,i)=><React.Fragment key={chapter}>{i>0&&<span style={{color:'#5f7166'}}>·</span>}
        <span style={{color:chapter===beat.chapter?'#c2ffd1':'#b1c1b6',fontWeight:chapter===beat.chapter?720:540}}>{chapter}</span>
      </React.Fragment>)}
    </div>}
    {wait&&<div style={{...rect(read?boxes.readMode:boxes.wait),textAlign:'right',fontSize:33,color:mint,fontWeight:610}}>{wait.label}</div>}
    {beat.caption&&(!beat.readback||beat.id==='long-plan')&&(!read||frame<toFrame(6800))&&!(beat.view==='close'&&film.endReceipt&&frame<toFrame(disclosureStartMs))&&<div style={{...rect(read?boxes.readCap:boxes.cap),...row,fontSize:beat.view==='close'?49:43,
      letterSpacing:beat.view==='close'?-1.2:-.75,fontWeight:600,
      whiteSpace:'nowrap',textShadow:'0 2px 11px #132019',color:beat.view==='close'?mint:chalk}}>{beat.caption}</div>}
    {beat.view==='close'&&film.voiceDisclosure&&frame>=toFrame(disclosureStartMs)&&
      <div style={{...rect(boxes.disclosure),fontSize:37,lineHeight:1.22,fontWeight:625,textShadow:'0 2px 10px #0b190d'}}>
        <div style={{display:'inline-block',background:'#0c2119c9',borderRadius:8,padding:'7px 14px'}}>
          {disclosureLines.map(line=><div key={line}>{line}</div>)}
        </div>
      </div>}
    {beat.voices.map((v,i)=><Sequence key={i} from={toFrame(v.atMs)} durationInFrames={Math.ceil(v.ms*fps/1000)} layout="none"><Audio src={staticFile(v.src)}/></Sequence>)}
    {film.click&&beat.guides.filter(g=>g.gesture!=='voice').map((g,i)=><Sequence key={i} from={toFrame(g.atMs)} durationInFrames={3} layout="none"><Audio src={staticFile(film.click!)} volume={.08}/></Sequence>)}
  </AbsoluteFill>;
}

export function PinpointLive(film:FilmProps){
  return <AbsoluteFill>{film.beats.map(b=><Sequence key={b.id} from={toFrame(b.startMs)}
    durationInFrames={toFrame(b.startMs+b.ms)-toFrame(b.startMs)}><Shot beat={b} film={film}/></Sequence>)}</AbsoluteFill>;
}
