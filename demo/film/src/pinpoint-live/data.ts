import type {Event} from './timeline.ts';
import type {ReadbackCard} from './readback.ts';
import {material} from './material.ts';

export const fps = 30;
export const disclosureLines = [
  'Glasses view: Even Hub simulator.',
  'Voice: prepared clips through a test microphone, transcribed by real speech-to-text.',
] as const;
export const requiredDisclosure=disclosureLines.join(' ');
export const disclosureStartMs=3200;
export const chapters = ['Read', 'Change', 'Approve', 'Steer', 'Reply'] as const;
export type Chapter = typeof chapters[number];
type Service = 't3' | 'notion' | 'gmail';
export type Rect = {x: number; y: number; w: number; h: number};
export type StoryBeat = {
  id: string; ms: number; view: 'hook' | 'display' | 'proof' | 'setup' | 'close';
  chapter?: Chapter; service?: Service; heading?: string; caption?: string;
  narration?: string; evidence?: string;
  setupStep?:1|2|3;setupText?:string;setupCommand?:string;
};
export const story = [
  {id:'long-plan', ms:6500, view:'proof', service:'t3', evidence:'original-plan', caption:'Can I catch the one line I’d change?', narration:'My agent wrote about {words} words for our release.'},
  {id:'hook', ms:7300, view:'hook', heading:'A few lines at a time.', caption:'Pinpoint 1.2 · A release fix on a walk', narration:'I’m on a walk. A few lines at a time. Can I catch the one I’d change?'},
  {id:'setup-access',ms:5500,view:'setup',setupStep:1,heading:'Configure local T3 access.',setupText:'Local API URL · access token · allowed projects',narration:'First, set up T3 access on my Mac.'},
  {id:'setup-desk',ms:4500,view:'setup',setupStep:2,heading:'Start Pinpoint Desk.',setupCommand:'cd apps/server\nnpm run desk',narration:'Then run Pinpoint Desk.'},
  {id:'setup-connect',ms:4000,view:'setup',setupStep:3,caption:'Code entry omitted for privacy. Public example shown.',narration:'Use its one-time code to connect.'},
  {id:'setup-ready',ms:3000,view:'setup',setupStep:3,caption:'My existing T3 threads appear.',narration:'My T3 threads appear.'},
  {id:'small-screen', ms:4000, view:'display', chapter:'Read', caption:'Approve or decline isn’t enough.', narration:'Reading is the hard part.'},
  {id:'read', ms:33000, view:'display', chapter:'Read', narration:'The pages turn by themselves. I can read before I act.'},
  {id:'change-why', ms:5000, view:'hook', chapter:'Change', heading:material.change.why, narration:material.change.why},
  {id:'change', ms:17000, view:'display', chapter:'Change', caption:'The note stays with that sentence.', narration:'Wait. That part.'},
  {id:'change-proof', ms:5700, view:'proof', chapter:'Change', service:'t3', evidence:'change-received', caption:'My note lands in the same T3 Code thread.'},
  {id:'revision', ms:5700, view:'proof', chapter:'Change', service:'t3', evidence:'revised-plan', caption:'The updated plan comes back.'},
  {id:'approve', ms:8000, view:'display', chapter:'Approve', caption:'Read the revised line before giving the go-ahead.', narration:'Now I can check what changed.'},
  {id:'started', ms:5000, view:'proof', chapter:'Approve', service:'t3', evidence:'run-started', caption:'The agent starts after my approval.'},
  {id:'steer', ms:11000, view:'display', chapter:'Steer', caption:'One more instruction while it’s working.', narration:'I can still steer it while it works.'},
  {id:'steer-proof', ms:6200, view:'proof', chapter:'Steer', service:'t3', evidence:'same-run-steer', caption:'The instruction reaches the run already in progress.'},
  {id:'reply', ms:11000, view:'display', chapter:'Reply', caption:'Read the result, then reply.', narration:'I read the result before replying.'},
  {id:'reply-proof', ms:5000, view:'proof', chapter:'Reply', service:'t3', evidence:'reply-received', caption:'The reply is in the thread.'},
  {id:'reply-why', ms:4000, view:'hook', chapter:'Reply', heading:material.reply.why, narration:material.reply.why},
  {id:'notion-before', ms:4000, view:'proof', service:'notion', evidence:'notion-before', caption:'A prepared release note in Notion.', narration:'Here’s a release note I set up for the demo.'},
  {id:'notion-action', ms:5000, view:'display', service:'notion'},
  {id:'notion-after', ms:5000, view:'proof', service:'notion', evidence:'notion-comment', caption:'The comment is attached to the paragraph.'},
  {id:'gmail-before', ms:4000, view:'proof', service:'gmail', evidence:'gmail-before', caption:'A test email draft, addressed to me.', narration:'This test email is only for my own inbox.'},
  {id:'gmail-action', ms:6000, view:'display', service:'gmail'},
  {id:'gmail-after', ms:5000, view:'proof', service:'gmail', evidence:'gmail-sent', caption:'One line changed. The test email is in Sent.'},
  {id:'close', ms:11000, view:'close', heading:'Read it. Point. Say it.', caption:'pinpoint.qolso.com', narration:'Read it. Point. Say it.'},
] as const satisfies readonly StoryBeat[];

export function storyFor(edition?:'judges'):readonly StoryBeat[]{
  return story.filter(b=>b.view!=='setup'||edition==='judges').filter(b=>edition!=='judges'||!['change-why','reply-why'].includes(b.id))
    .map(b=>edition==='judges'&&b.id==='hook'?{...b,caption:'Developer, reviewing a release on a walk.',
      narration:'Instead of starting another Even AI chat, Pinpoint lets me pinpoint a line and steer the T3 work already running on my Mac.'}:
      edition==='judges'&&b.id==='reply'?{...b,narration:'The package check is done. I keep the real phone test open.'}:b);
}

export type ShotId = typeof story[number]['id'];
export type CaptureRef = {path:string; width:number; height:number};
export type Segment = {
  take:string; fromMs:number;
  // Optional normal-speed spans within a display shot, separated only by real waits.
  spans?:{fromMs:number; ms:number}[];
  focus?:Rect; focusAfterMs?:number; focusForMs?:number;
};
export type VoiceFile = {src:string; atMs:number; ms:number};
export type Claim = {take?:string; resultId:string; visible:string};
export type ProofChoice = {kind:'screen'}|{kind:'readback';record:string};
export type Take = CaptureRef & {timeline:string; startedAtUnixMs?:number; surface:'g2-simulator' | 'connection' | Service; videoZeroMs:number;
  connectionStage?:'form'|'inbox';
  reviewedPrefix?:{review:string;throughMs:number;confirmedThrough?:'send-change'|'steer'};
  reviewedSegment?:{review:string;fromMs:number;throughMs:number;sentResultId:string}};
// Only reviewed, film-safe media goes in public/live-take/. Paths in this manifest
// are relative to public/. IDs are local, non-private references, not account data.
export type WaitCut = {take:string; fromMs:number; toMs:number}|{from:{take:string; atMs:number}; to:{take:string; atMs:number}};
export type TakeManifest = {
  edition?:'judges';connectionReview?:string;
  takes: Record<string, Take>;
  shots: Partial<Record<ShotId, {ms?:number; source?:Segment; proof?:ProofChoice; caption?:string; wait?:WaitCut}>>;
  claims: Record<string, Claim>;
  readbacks?: Record<string,string>;
  // Hash the separately retained original, not the cropped view or excerpt.
  originalAnswer?: {sha256:string; threadId:string};
  replyReason?: string;
  replySpeech?: string;
  review: {releaseCode:true; privacyAndClaimsReviewed:true; sha256:Record<string,string>};
};
export type Guide = {atMs:number; startMs:number; stopMs:number; gesture:GestureName; label:string; result:string};
export type GestureName = 'up' | 'down' | 'tap' | 'double' | 'hold' | 'voice';
export type ResolvedBeat = StoryBeat & {
  startMs:number;
  capture?:CaptureRef & {type:'image'|'video'; startMs:number; pageStills?:{atMs:number;path:string}[]; cuts?:{startMs:number; ms:number}[]; focus?:Rect; focusAfterMs?:number};
  guides:Guide[];
  autoRead?:boolean; autoReadAtMs?:number;
  readFocus?:{atMs:number; untilMs:number; rect:Rect};
  voices:VoiceFile[];
  waits:{atMs:number; ms:number; label:string}[];
  wordCount?:number; previewPlan?:string[]; proofVisibleAtMs?:number;
  proofDesign?:'screen'|'readback'; readback?:ReadbackCard; proofFixtureText?:string;
};
export type FilmProps = {
  edition?:'judges';
  mode:'preview'|'final'; opticsQA?:{look:'before'|'after';hideHud?:boolean}; beats:ResolvedBeat[]; durationMs:number;
  // Final props are produced only after file/receipt/clock checks.
  checked?:true; endReceipt?:string; voiceDisclosure?:string; click?:string;
};
export type RecordedTake = Take & {events:Event[]; durationMs:number};

export const boxes = {
  head:{x:96,y:72,w:1728,h:70},
  hud:{x:182,y:166,w:1152,h:576},
  guide:{x:1380,y:197,w:476,h:500},
  proof:{x:96,y:169,w:1728,h:609},
  answer:{x:102,y:150,w:1700,h:628},
  proofFact:{x:102,y:790,w:1190,h:44},
  readbackFact:{x:102,y:738,w:1190,h:48},
  focusNote:{x:182,y:760,w:1152,h:58},
  wait:{x:1350,y:839,w:460,h:50},
  chapters:{x:92,y:836,w:1170,h:58},
  cap:{x:92,y:917,w:1736,h:92},
  readHead:{x:96,y:14,w:1728,h:61},
  readHud:{x:96,y:82,w:1728,h:864},
  readChapters:{x:92,y:975,w:1170,h:52},
  readMode:{x:1280,y:975,w:540,h:52},
  readCap:{x:92,y:1036,w:1140,h:40},
  disclosure:{x:102,y:778,w:1712,h:110},
} satisfies Record<string, Rect>;

// Layout rehearsal only; these cues never enter the final build.
export const previewEvents: Partial<Record<ShotId, Event[]>> = {
  change:[{t:3400,kind:'input',gesture:'tap',label:'Pick this line'},
    {t:5850,kind:'input',gesture:'hold',label:'Talk'},
    {t:7950,kind:'voice',text:'',audio:''},
    {t:14400,kind:'input',gesture:'tap',label:'Send'}],
  approve:[{t:5700,kind:'input',gesture:'tap',label:'Approve plan'}],
  steer:[{t:3000,kind:'input',gesture:'tap',label:'Steer live'},
    {t:5300,kind:'voice',text:'',audio:''},
    {t:9100,kind:'input',gesture:'tap',label:'Send'}],
  reply:[{t:5100,kind:'voice',text:'',audio:''},{t:8950,kind:'input',gesture:'tap',label:'Send'}],
  'notion-action':[{t:750,kind:'input',gesture:'tap',label:'Pick paragraph'},
    {t:2250,kind:'voice',text:'',audio:''},{t:3890,kind:'input',gesture:'tap',label:'Send'}],
  'gmail-action':[{t:1200,kind:'input',gesture:'tap',label:'Fix this line'},
    {t:3000,kind:'voice',text:'',audio:''},{t:4800,kind:'input',gesture:'tap',label:'Send'}],
};

// Native official-simulator placeholders. Same bytes as the recorder's UI
// check directory, staged from ignored output only while rendering a preview.
export const nativePreview:Partial<Record<ShotId,string>>={
  'small-screen':'reader',read:'rehearsal/page-08',change:'sentence-highlighted',
  approve:'decision',steer:'live',reply:'decision','notion-action':'sentence-highlighted','gmail-action':'sentence-highlighted',
};
