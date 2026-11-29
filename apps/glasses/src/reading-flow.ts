import type { State } from './model';
import { createReader, readerMove, readerPage, readerPause, readerTick, readerToggle, type ReaderState } from './reader';

export interface ReadingView {
  reader: ReaderState;
  full: boolean;
  threadId: string;
  sourceMessageId: string;
}

/** Read the original version of the work, never an AI-generated replacement summary. */
export function startReading(state: State, restart = false): State {
  const deck=state.deck;
  if(!deck || state.recordingStartedAt!==null || state.sending)return state;
  const full=typeof deck.sourceText==='string'&&deck.sourceText.trim().length>0;
  const source=full?deck.sourceText!:deck.points.map(p=>p.quote).join('\n\n');
  if (!source.trim()) return state;
  const old=state.reading;
  const reusable=!restart&&old?.threadId===deck.threadId&&old.sourceMessageId===deck.sourceMessageId&&old.reader.document.source===source;
  return {...state,screen:'reader',reading:reusable?{...old,reader:readerPause(old.reader)}:{reader:createReader(source,{maxPx:530,maxLines:5,maxChars:56}),full,threadId:deck.threadId,sourceMessageId:deck.sourceMessageId},ask:null,askLoading:false};
}

export function pauseReading(state: State): State {
  return state.reading?{...state,reading:{...state.reading,reader:readerPause(state.reading.reader)}}:state;
}
export function toggleReading(state: State, now:number): State {
  return state.screen==='reader'&&state.reading?{...state,reading:{...state.reading,reader:readerToggle(state.reading.reader,now)}}:state;
}
export function moveReading(state: State, delta:number): State {
  return state.reading?{...state,reading:{...state.reading,reader:readerMove(state.reading.reader,delta)}}:state;
}
export function tickReading(state: State, now:number): State {
  return state.screen==='reader'&&state.reading?{...state,reading:{...state.reading,reader:readerTick(state.reading.reader,now)}}:state;
}

/** Offer only genuine quoted points that overlap the page, never guess a nearby anchor. */
export function readingPoints(state: State): number[] {
  if(!state.reading||!state.deck||state.reading.threadId!==state.deck.threadId||state.reading.sourceMessageId!==state.deck.sourceMessageId)return [];
  const page=readerPage(state.reading.reader);
  if (!page) return [];
  const source=state.reading.reader.document.source;
  return state.deck.points.flatMap((point,index)=>{
    if(!point.quote)return [];
    let at=source.indexOf(point.quote);
    while(at>=0){
      if(at<page.end&&at+point.quote.length>page.start)return [index];
      at=source.indexOf(point.quote,at+1);
    }
    return [];
  });
}

export function reviewReadingPoint(state: State,index:number): State {
  if(!readingPoints(state).includes(index))return state;
  return {...pauseReading(state),screen:'review',focus:index,routineOpen:true,ask:null,askLoading:false,editResult:null};
}
