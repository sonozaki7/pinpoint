// Synthetic layout-only fixture; never an external account or service mutation.
import { initialState, startReview, openDeck, press, moveFocus, applySentenceVoice, applyEdit, doubleTap } from '../src/model';
import { startReading } from '../src/reading-flow';
import { sentenceFeedback } from '../src/sentence-feedback';
import { pageFor } from '../src/display';
import type { Deck, InboxItem } from '../../../shared/contract';
const quote='You can install Pinpoint from the Even store.';
const original=['A quick note for the Pinpoint beta walkthrough.',quote,'Keep the desk running on your Mac, then connect Pinpoint with its one-time code.','Start by opening a short review and checking that it came from your paired desk.'].join('\n');
const item: InboxItem={threadId:'gmail:fixture',title:'Native layout fixture',app:'gmail',project:'Test',attention:'report',summary:'Draft',updatedAt:'2026-01-01',pointCount:1,draftNotes:0,deckReady:true};
const deck: Deck={threadId:item.threadId,title:item.title,sourceMessageId:'fixture-draft',sourceVersion:'fixture-version',sourceText:original,recipient:'self@example.com',attention:'report',headline:'Draft',createdAt:item.updatedAt,splitter:'fixture',points:[{id:'p1',index:1,kind:'draft',quote,glance:'Install beta'}]};
function make(long:boolean){
 let state=press(startReading(openDeck(startReview({...initialState({demo:true,loading:false}),inbox:[item],worn:true},item),deck),true),0).state;
 for(let n=0;n<8&&state.reading!.selected!.quote!==quote;n++)state=moveFocus(state,1);
 const spoken='Say install the beta using the QR code.'+(long?' Keep every setup qualification and check the account before continuing.'.repeat(6):'');
 state=applySentenceVoice({...state,transcribing:true},spoken,0);
 return applyEdit(state,{ok:true,pointId:'p1',before:quote,after:'Install the beta using the QR code.'+(long?' Keep the paired desk running and read the changed sentence before sending.'.repeat(8):''),method:'say'});
}
const pages=[{name:'short',page:pageFor(make(false),0)}];
let state=make(true);
const count=sentenceFeedback(state)!.pages.length;
for(let i=0;i<count;i++){pages.push({name:'long-'+(i+1),page:pageFor(state,0)});state=moveFocus(state,1)}
pages.push({name:'original-reader',page:pageFor(doubleTap(state,0).state,0)});
console.log(JSON.stringify({scope:'Synthetic native layout only; no provider writes or physical hardware proof',longPages:count,pages}));
