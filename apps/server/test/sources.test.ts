import { createHash } from 'node:crypto';
import { NotionConnector } from '../src/connectors/notion.js';
import type { ReviewedDraftConnector } from '../src/connectors/gmail.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Deck,
  EditResult,
  ReviewDraft,
  SendResult,
} from '../../../shared/contract.js';
import type {
  DraftMessage,
  NoteHit,
  NotesConnector,
  ReviewConnector,
  ReviewPage,
  ReviewPageDetail,
} from '../src/connectors/types.js';
import { DeckStore } from '../src/core/decks.js';
import { loadDemoData } from '../src/core/demo.js';
import { readEnv } from '../src/core/env.js';
import { FakeTelegramNotifier, FakeT3Client } from '../src/core/fakes.js';
import { ReviewStore } from '../src/core/reviews.js';
import { PinpointService } from '../src/core/service.js';
import { createNaiveSplitter } from '../src/core/splitter/index.js';
import type { Splitter } from '../src/core/splitter/types.js';
import type { AttentionSource, AttentionThread } from '../src/core/types.js';
import { createApp } from '../src/http/app.js';
import { createSources } from '../src/sources/index.js';
import { GmailDraftSource, withGmailReview } from '../src/sources/gmail.js';
import { NotionReviewSource, anchorFor } from '../src/sources/notion.js';
import type { VoiceTranscriber } from '../src/voice/service.js';

const stubVoice: VoiceTranscriber = {
  async transcribe() {
    return { text: 'No, change it', via: 't3' };
  },
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pinpoint-sources-'));
}

function notionThread(id = 'page-1'): AttentionThread {
  return {
    threadId: `notion:${id}`,
    title: 'Launch post: Pinpoint 1.0 (draft)',
    project: 'Notion',
    attention: 'report',
    updatedAt: '2026-11-27T09:00:00.000Z',
    app: 'notion',
  };
}

const blocks = [
  { id: 'blk-1', text: 'Pinpoint turns long replies into points.' },
  { id: 'blk-2', text: 'Each point quotes the exact line it refers to.' },
  { id: 'blk-3', text: 'The launch starts with design partners.' },
  { id: 'blk-4', text: 'Available to every customer starting today.' },
];

function fakeNotion(options: { rejectBlockComment?: boolean; customBlocks?: typeof blocks } = {}) {
  const calls: {
    blockComments: { blockId: string; text: string }[];
    pageComments: { pageId: string; text: string }[];
    statuses: { pageId: string; status: string }[];
  } = { blockComments: [], pageComments: [], statuses: [] };
  const reviews: ReviewConnector = {
    async listReviewPages(): Promise<ReviewPage[]> {
      return [
        {
          id: 'page-1',
          url: 'https://www.notion.so/page-1',
          title: 'Launch post: Pinpoint 1.0 (draft)',
          updatedAt: '2026-11-27T09:00:00.000Z',
        },
      ];
    },
    async getReviewPage(pageId: string): Promise<ReviewPageDetail> {
      return {
        id: pageId,
        url: 'https://www.notion.so/page-1',
        title: 'Launch post: Pinpoint 1.0 (draft)',
        updatedAt: '2026-11-27T09:00:00.000Z',
        blocks: (options.customBlocks ?? blocks).map((block) => ({ ...block })),
      };
    },
    async commentOnBlock(blockId, text) {
      if (options.rejectBlockComment) throw new Error('block comments are unsupported');
      calls.blockComments.push({ blockId, text });
    },
    async commentOnPage(pageId, text) {
      calls.pageComments.push({ pageId, text });
    },
    async setReviewStatus(pageId, status) {
      calls.statuses.push({ pageId, status });
    },
  };
  return { reviews, calls };
}

const splitter: Splitter = {
  label: 'test:notion',
  async split() {
    return {
      headline: 'Launch page: 4 claims',
      splitter: 'test:notion',
      points: blocks.map((block) => ({
        kind: 'claim',
        glance: block.text,
        quote: block.text,
      })),
    };
  },
};

async function notionDeck(source: AttentionSource): Promise<Deck> {
  const { buildDeck } = await import('../src/core/decks.js');
  return buildDeck(splitter, notionThread(), source);
}

function gmailDraft(): DraftMessage {
  return {
    id: 'draft-1',
    messageId: 'msg-1',
    threadId: 'thread-1',
    to: 'Priya Shah <priya@acme.example>',
    toName: 'Priya',
    subject: 'Re: Acme contract - net-45 terms',
    body:
      "Hi Priya,\n\nThanks for sending the revised contract over. We're happy to agree to net-60 payment terms. " +
      'We can have the signed copy back to you by Friday.\n\nBest,\nSam',
    updatedAt: '2026-11-27T09:12:00.000Z',
    link: 'https://mail.google.com/mail/u/0/#drafts/draft-1',
  };
}

function fakeGmail(body?: string) {
  const original = {...gmailDraft(), ...(body !== undefined ? {body} : {})};
  const calls: { updated: string[]; sent: number } = { updated: [], sent: 0 };
  const drafts: ReviewedDraftConnector = {
    async listDrafts() {
      return [original];
    },
    async getDraft() {
      return original;
    },
    async getReviewedDraft() {
      return { draft: original, version: createHash('sha256').update(original.body).digest('hex'), raw: 'fixture', recipient: 'you' };
    },
    async updateDraft() {
      throw new Error('Legacy update should never be used for review sends');
    },
    async sendDraft() {
      throw new Error('Legacy send should never be used for review sends');
    },
    async sendReviewedDraft(_snapshot, body) {
      calls.updated.push(body);
      calls.sent += 1;
      return {
        id: 'sent-1',
        threadId: 'thread-1',
        link: 'https://mail.google.com/mail/u/0/#all/thread-1',
      };
    },
  };
  const notes: NotesConnector = {
    async search(): Promise<NoteHit[]> {
      return [
        {
          id: 'note-acme',
          title: 'Acme contract',
          text: 'Acme contract: net-45 agreed with Priya on Nov 12; clause 12 to be narrowed',
          url: 'https://www.notion.so/acme',
        },
      ];
    },
    async createTask() {
      return { id: 'task', url: 'https://www.notion.so/task' };
    },
  };
  return { drafts, notes, calls };
}

describe('Notion review source', () => {
  it('anchors each point to the block containing its quote', async () => {
    const { reviews } = fakeNotion();
    const source = new NotionReviewSource({ notion: reviews });
    const threads = await source.listAttention();
    expect(threads[0]).toMatchObject({
      threadId: 'notion:page-1',
      app: 'notion',
      project: 'Notion',
    });

    const detail = await source.getSource('notion:page-1');
    expect(detail.source.text).toContain('Available to every customer starting today.');
    expect(detail.source.blocks?.map((block) => block.id)).toEqual([
      'blk-1',
      'blk-2',
      'blk-3',
      'blk-4',
    ]);

    const deck = await notionDeck(detail.source);
    expect(deck.points.map((point) => point.anchor)).toEqual([
      'blk-1',
      'blk-2',
      'blk-3',
      'blk-4',
    ]);
    expect(deck.points.find((point) => point.quote.includes('every customer'))?.flag).toBe(
      'check this',
    );
  });

  it('comments on the exact block and sets "Changes requested"', async () => {
    const { reviews, calls } = fakeNotion();
    const source = new NotionReviewSource({ notion: reviews });
    const detail = await source.getSource('notion:page-1');
    const deck = await notionDeck(detail.source);
    const point = deck.points.find((candidate) => candidate.quote.includes('every customer'))!;
    const draft: ReviewDraft = {
      threadId: 'notion:page-1',
      sourceMessageId: detail.source.sourceMessageId,
      notes: [
        {
          pointId: point.id,
          verdict: 'object',
          text: 'Say 10% today and everyone by Friday.',
        },
      ],
      seen: [],
      updatedAt: new Date().toISOString(),
    };

    const delivery = await source.deliver({
      thread: notionThread(),
      deck,
      draft,
      message: 'review',
      source: detail.source,
    });
    expect(calls.blockComments).toEqual([
      {
        blockId: 'blk-4',
        text: 'Change: Say 10% today and everyone by Friday. — via Pinpoint (G2)',
      },
    ]);
    expect(calls.statuses).toEqual([{ pageId: 'page-1', status: 'Changes requested' }]);
    expect(delivery.receipt?.lines.map((line) => line.text)).toEqual([
      '1 comment on Launch post',
      'Status: Changes requested',
    ]);
    expect(delivery.receipt?.lines.every((line) => line.ok)).toBe(true);
  });

  it('approves a page with no notes', async () => {
    const { reviews, calls } = fakeNotion();
    const source = new NotionReviewSource({ notion: reviews });
    const detail = await source.getSource('notion:page-1');
    const deck = await notionDeck(detail.source);
    const delivery = await source.deliver({
      thread: notionThread(),
      deck,
      draft: {
        threadId: 'notion:page-1',
        sourceMessageId: detail.source.sourceMessageId,
        notes: [],
        seen: [],
        updatedAt: new Date().toISOString(),
      },
      message: 'review',
      source: detail.source,
    });
    expect(calls.blockComments).toEqual([]);
    expect(calls.statuses).toEqual([{ pageId: 'page-1', status: 'Approved' }]);
    expect(delivery.receipt?.lines[0]?.text).toBe('0 comments on Launch post');
  });

  it.each(['text changed', 'same words on replacement blocks'] as const)(
    'does not write an old Notion review when %s before delivery', async (change) => {
      const { reviews, calls } = fakeNotion();
      const source = new NotionReviewSource({ notion: reviews });
      const { source: original } = await source.getSource('notion:page-1');
      const deck = await notionDeck(original);
      const read = reviews.getReviewPage.bind(reviews);
      reviews.getReviewPage = async (id) => ({
        ...await read(id),
        blocks: blocks.map((block) => change === 'text changed'
          ? {...block, text:block.text + ' Updated.'} : {...block, id:'replacement-' + block.id}),
      });
      await expect(source.deliver({thread:notionThread(),deck,source:original,message:'',
        draft:{threadId:deck.threadId,sourceMessageId:original.sourceMessageId,
          seen:[],notes:[],updatedAt:deck.createdAt},
      })).rejects.toMatchObject({reason:{code:'changed',message:'Notion page changed. Review it again.'}});
      expect(calls.blockComments).toEqual([]);
      expect(calls.pageComments).toEqual([]);
      expect(calls.statuses).toEqual([]);
    });

  it('does not guess that an unreadable Notion page is still the reviewed version', async () => {
    const { reviews, calls } = fakeNotion();
    const source = new NotionReviewSource({ notion: reviews });
    const { source: original } = await source.getSource('notion:page-1');
    const deck = await notionDeck(original);
    reviews.getReviewPage = async () => { throw new TypeError('read disconnected'); };
    await expect(source.deliver({thread:notionThread(),deck,source:original,message:'',
      draft:{threadId:deck.threadId,sourceMessageId:original.sourceMessageId,
        seen:[],notes:[],updatedAt:deck.createdAt},
    })).rejects.toMatchObject({reason:{code:'source_error',message:'Could not verify Notion. Nothing posted.'}});
    expect(calls.blockComments).toEqual([]);
    expect(calls.statuses).toEqual([]);
  });

  it.each(['changed', 'unreadable'] as const)(
    'keeps confirmed Notion comments but never updates status when the page becomes %s during the batch', async (change) => {
      const { reviews, calls } = fakeNotion();
      const source = new NotionReviewSource({ notion: reviews });
      const { source: original } = await source.getSource('notion:page-1');
      const deck = await notionDeck(original);
      const read = reviews.getReviewPage.bind(reviews);
      const comment = reviews.commentOnBlock.bind(reviews);
      reviews.commentOnBlock = async (id,text) => {
        await comment(id,text);
        reviews.getReviewPage = change === 'unreadable'
          ? async () => { throw new TypeError('read disconnected after comment'); }
          : async (pageId) => ({...await read(pageId),blocks:[...blocks,{id:'new-block',text:'New unreviewed content.'}]});
      };
      const result = await source.deliver({thread:notionThread(),deck,source:original,message:'',
        draft:{threadId:deck.threadId,sourceMessageId:original.sourceMessageId,
          seen:[],updatedAt:deck.createdAt,notes:[{pointId:deck.points[0]!.id,verdict:'note',text:'Check this.'}]},
      });
      expect(calls.blockComments).toHaveLength(1);
      expect(calls.statuses).toEqual([]);
      expect(result.error).toBe('Send unconfirmed. Check Notion.');
      expect(result.receipt?.lines.map(({text,ok})=>({text,ok}))).toEqual([
        {text:'1 of 1 comments confirmed',ok:true},
        {text:change === 'changed' ? 'Page changed. Status not attempted' : 'Page unverified. Status not attempted',ok:false},
      ]);
    });

  it.each([429,403])('stops at a proven first refusal (%i), with nothing posted', async (status) => {
    const fixture = fakeNotion();
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      object:'error',status,code:status===429 ? 'rate_limited' : 'restricted_resource',
    },{status}));
    const notion = new NotionConnector({token:'fixture-only',fetchImpl,retryDelay:0});
    fixture.reviews.commentOnBlock = notion.commentOnBlock.bind(notion);
    const source = new NotionReviewSource({notion:fixture.reviews});
    const {source:detail} = await source.getSource('notion:page-1');
    const deck = await notionDeck(detail);
    const deliver = source.deliver({
      thread:notionThread(),deck,source:detail,message:'',
      draft:{threadId:deck.threadId,sourceMessageId:detail.sourceMessageId,seen:[],updatedAt:deck.createdAt,
        notes:deck.points.map(({id})=>({pointId:id,verdict:'note',text:'Check this.'}))},
    });
    await expect(deliver).rejects.toMatchObject({reason:{code:'notion_refused',message:'Notion refused the comment. Nothing posted.'}});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).parent).toEqual({block_id:'blk-1'});
    expect(fixture.calls.pageComments).toEqual([]);
    expect(fixture.calls.statuses).toEqual([]);
  });

  it.each(['refused second comment','lost second comment','refused status','lost status'] as const)(
    'keeps only confirmed progress in the receipt after %s', async (caseName) => {
      const fixture = fakeNotion();
      const targets:string[] = [];
      const fetchImpl = vi.fn<typeof fetch>(async (_url,init) => {
        const request = JSON.parse(String(init?.body)) as {parent:{block_id:string}};
        targets.push(request.parent.block_id);
        if (targets.length===2 && caseName.endsWith('comment')) {
          if (caseName.startsWith('lost')) throw new TypeError('connection dropped after upload');
          return Response.json({object:'error',status:400,code:'validation_error'},{status:400});
        }
        return Response.json({object:'comment',id:'comment-fixture'});
      });
      const notion = new NotionConnector({token:'fixture-only',fetchImpl,retryDelay:0});
      fixture.reviews.commentOnBlock = notion.commentOnBlock.bind(notion);
      const statusFetch = vi.fn<typeof fetch>(async (url,init) => {
        if (init?.method==='GET') return String(url).includes('/databases/')
          ? Response.json({data_sources:[{id:'fixture-source'}]})
          : Response.json({properties:{Name:{type:'title'},Status:{type:'status'}}});
        if(caseName==='lost status') throw new TypeError('connection dropped after upload');
        return Response.json({object:'error',status:403,code:'restricted_resource'},{status:403});
      });
      const statusNotion = new NotionConnector({token:'fixture-only',reviewDb:'fixture',fetchImpl:statusFetch,retryDelay:0});
      fixture.reviews.setReviewStatus = statusNotion.setReviewStatus.bind(statusNotion);
      const source = new NotionReviewSource({notion:fixture.reviews});
      const {source:detail} = await source.getSource('notion:page-1');
      const deck = await notionDeck(detail);
      const result = await source.deliver({thread:notionThread(),deck,source:detail,message:'',
        draft:{threadId:deck.threadId,sourceMessageId:detail.sourceMessageId,seen:[],updatedAt:deck.createdAt,
          notes:deck.points.slice(0,3).map(({id})=>({pointId:id,verdict:'note',text:'Check this.'}))},
      });
      expect(result.error).toBe('Send unconfirmed. Check Notion.');
      expect(fixture.calls.pageComments).toEqual([]);
      const statusWrites = statusFetch.mock.calls.filter(([,init])=>init?.method==='PATCH');
      const receipt=result.receipt?.lines.map(({text,ok})=>({text,ok}));
      if(caseName.endsWith('comment')) {
        expect(targets).toEqual(['blk-1','blk-2']);
        expect(statusFetch).not.toHaveBeenCalled();
        expect(receipt).toEqual([
          {text:'1 of 3 comments confirmed',ok:true},
          {text:caseName.startsWith('lost') ? 'Comment 2 unconfirmed' : 'Comment 2 refused',ok:false},
          {text:'Status not attempted',ok:false},
        ]);
      } else {
        expect(targets).toEqual(['blk-1','blk-2','blk-3']);
        expect(statusWrites).toHaveLength(1);
        expect(receipt).toEqual([
          {text:'3 of 3 comments confirmed',ok:true},
          {text:caseName.startsWith('lost') ? 'Status unconfirmed' : 'Status refused',ok:false},
        ]);
      }
    });

  it('refuses a fuzzy block before posting any part of the review', async () => {
    const fixture = fakeNotion();
    const source = new NotionReviewSource({notion:fixture.reviews});
    const {source:detail} = await source.getSource('notion:page-1');
    const deck = await notionDeck(detail);
    const first = deck.points[0]!, second = deck.points[1]!;
    // A cached/model anchor alone cannot prove a quote is on this block.
    second.quote = 'The launch with new customers.';
    second.anchor = 'blk-2';
    await expect(source.deliver({thread:notionThread(),deck,source:detail,message:'',
      draft:{threadId:deck.threadId,sourceMessageId:detail.sourceMessageId,seen:[],updatedAt:deck.createdAt,
        notes:[first,second].map(({id})=>({pointId:id,verdict:'note',text:'Check this.'}))},
    })).rejects.toMatchObject({reason:{code:'changed'}});
    expect(fixture.calls.blockComments).toEqual([]);
    expect(fixture.calls.pageComments).toEqual([]);
    expect(fixture.calls.statuses).toEqual([]);
  });


  it.each([
    ['the quote is on two blocks', ['Same wording.', 'Same wording.']],
    ['one occurrence crosses a block boundary', ['Same', 'wording.', 'Same wording.']],
  ] as const)('does not trust a cached anchor when %s', async (_label, texts) => {
    const {reviews} = fakeNotion({customBlocks:texts.map((text,index)=>({id:'block-'+index,text}))});
    const {source} = await new NotionReviewSource({notion:reviews}).getSource('notion:page-1');
    const deck = await notionDeck(source);
    const candidate = deck.points[0]!;
    expect(anchorFor({...candidate,quote:'Same wording.',anchor:'block-0'},source)).toBeUndefined();
  });

  it('keeps a partial real-adapter result blocked by the journal, with a different key and after restart', async () => {
    const fixture = fakeNotion();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({object:'comment',id:'confirmed'}))
      .mockResolvedValue(Response.json({object:'error',status:503,code:'service_unavailable'}, {status:503}));
    const connector = new NotionConnector({token:'fixture-only',fetchImpl,retryDelay:0});
    fixture.reviews.commentOnBlock = connector.commentOnBlock.bind(connector);
    const source = new NotionReviewSource({notion:fixture.reviews});
    const dir = tempDir();
    const initService = () => {
      const env=readEnv({PINPOINT_MODE:'live',PINPOINT_DATA_DIR:dir,T3_PROJECTS:'fixture'});
      return new PinpointService({env,t3:new FakeT3Client([]),t3Live:false,sources:[source],
        telegram:new FakeTelegramNotifier(),splitter,decks:new DeckStore(dir),reviews:new ReviewStore(dir),voice:stubVoice});
    };
    const service=initService();
    let restarted: PinpointService | undefined;
    try {
      await service.preload();
      const id='notion:page-1';
      const ready=await service.getDeckHttp(id);
      if(ready.status!=='ready') throw new Error('Expected a fixture deck');
      const notes=ready.deck.points.slice(0,3).map(({id:pointId})=>({pointId,verdict:'note' as const,text:'Fixture feedback.'}));
      const draft=await service.putDraft(id,{sourceVersion:ready.deck.sourceVersion,notes});
      const options={sourceVersion:draft.sourceVersion,revision:draft.revision,requestKey:'original'};
      const result=await service.send(id,options);
      expect(result).toMatchObject({ok:false,code:'send_unconfirmed',error:'Send unconfirmed. Check Notion.'});
      expect(result.receipt?.lines.map(({text,ok})=>({text,ok}))).toEqual([
        {text:'1 of 3 comments confirmed',ok:true},
        {text:'Comment 2 unconfirmed',ok:false},
        {text:'Status not attempted',ok:false},
      ]);
      expect(await service.send(id,options)).toEqual(result);
      restarted=initService();
      await restarted.preload();
      expect(await restarted.send(id,{...options,requestKey:'fresh-key'})).toEqual(result);
      expect(fetchImpl.mock.calls.map(([,init])=>JSON.parse(String(init?.body)).parent))
        .toEqual([{block_id:'blk-1'},{block_id:'blk-2'}]);
      expect(fixture.calls.pageComments).toEqual([]);
      expect(fixture.calls.statuses).toEqual([]);
    } finally {
      await service.stop();
      await restarted?.stop();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });
});

describe('Gmail draft source', () => {
  it('lists drafts under gmail: ids and flags a sentence the linked note contradicts', async () => {
    const { drafts, notes } = fakeGmail();
    const source = new GmailDraftSource({ drafts, notes });
    const threads = await source.listAttention();
    expect(threads[0]).toMatchObject({
      threadId: 'gmail:draft-1',
      app: 'gmail',
      project: 'Gmail',
    });

    const detail = await source.getSource('gmail:draft-1');
    const deck = await notionDeckForGmail(detail.source);
    expect(deck.points).toHaveLength(3);
    expect(deck.points.every((point) => point.kind === 'draft')).toBe(true);
    expect(deck.points.find((point) => point.quote.includes('net-60'))?.flag).toBe(
      'notes say net-45',
    );
  });

  it('edits one sentence and sends the verified version', async () => {
    const { drafts, notes, calls } = fakeGmail();
    const source = new GmailDraftSource({ drafts, notes });
    const detail = await source.getSource('gmail:draft-1');
    const thread: AttentionThread = {
      threadId: 'gmail:draft-1',
      title: 'Draft reply to Priya: contract terms',
      project: 'Gmail',
      attention: 'report',
      updatedAt: '2026-11-27T09:12:00.000Z',
      app: 'gmail',
    };
    const deck = await notionDeckForGmail(detail.source);
    const point = deck.points.find((candidate) => candidate.quote.includes('net-60'))!;

    const edit = await source.edit({
      thread,
      point,
      before: point.quote,
      text: 'Net-45, not net-60.',
    });
    expect(edit).toEqual({
      ok: true,
      pointId: point.id,
      before: "We're happy to agree to net-60 payment terms.",
      after: "We're happy to agree to net-45 payment terms.",
      method: 'replace',
    });

    const draft: ReviewDraft = {
      threadId: thread.threadId,
      sourceMessageId: detail.source.sourceMessageId,
      notes: [
        {
          pointId: point.id,
          verdict: 'note',
          text: 'Net-45, not net-60.',
          after: edit.after,
        },
      ],
      seen: [],
      updatedAt: new Date().toISOString(),
    };
    const delivery = await withGmailReview({ sourceVersion:deck.sourceVersion, revision:'fixture' }, '/unused',
      () => source.deliver({ thread, deck, draft, message:'review', source: detail.source }),
      {currentRevision: () => 'fixture'});
    expect(calls.updated).toHaveLength(1);
    expect(calls.updated[0]).toContain("We're happy to agree to net-45 payment terms.");
    expect(calls.updated[0]).not.toContain('net-60');
    expect(calls.sent).toBe(1);
    expect(delivery.delivered).toBe('gmail');
    expect(delivery.receipt?.lines[0]).toMatchObject({
      app: 'gmail',
      text: 'Sent to Priya',
      ok: true,
      link: 'https://mail.google.com/mail/u/0/#all/thread-1',
    });
  });

  it('returns the glasses failure message for an unknown note without an LLM', async () => {
    const { drafts } = fakeGmail();
    const source = new GmailDraftSource({ drafts });
    const detail = await source.getSource('gmail:draft-1');
    const deck = await notionDeckForGmail(detail.source);
    const point = deck.points[0]!;
    const edit = await source.edit({
      thread: {
        threadId: 'gmail:draft-1',
        title: 'Draft',
        project: 'Gmail',
        attention: 'report',
        updatedAt: new Date().toISOString(),
        app: 'gmail',
      },
      point,
      before: point.quote,
      text: 'Make this friendlier.',
    });
    expect(edit).toMatchObject({ ok: false, error: "Couldn't change this line" });
  });
});

async function notionDeckForGmail(source: AttentionSource): Promise<Deck> {
  const { buildDeck } = await import('../src/core/decks.js');
  return buildDeck(createNaiveSplitter(), {
    threadId: 'gmail:draft-1',
    title: 'Draft reply to Priya: contract terms',
    project: 'Gmail',
    attention: 'report',
    updatedAt: new Date().toISOString(),
    app: 'gmail',
  }, source);
}

describe('source merging', () => {
  it('uses notion:/gmail: ids in live mode for configured sources', async () => {
    const dir = tempDir();
    try {
      const env = readEnv({
        PINPOINT_MODE: 'live',
        T3_PROJECTS: 'pinpoint',
        PINPOINT_DATA_DIR: dir,
        NOTION_TOKEN: 'test-token',
        NOTION_REVIEW_DB: 'db-1',
      });
      const { reviews } = fakeNotion();
      const { drafts, notes } = fakeGmail();
      const { sources } = createSources(env, new FakeT3Client([]), {
        connectors: { reviews, drafts, notes },
      });
      expect(sources.map((source) => source.app)).toEqual(['t3', 'notion', 'gmail']);

      const notion = sources.find((source) => source.app === 'notion')!;
      expect((await notion.listAttention())[0]?.threadId).toBe('notion:page-1');
      const gmail = sources.find((source) => source.app === 'gmail')!;
      expect((await gmail.listAttention())[0]?.threadId).toBe('gmail:draft-1');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges T3, Notion and Gmail items in one inbox and sends the right receipt', async () => {
    const dir = tempDir();
    let service: PinpointService | null = null;
    try {
      const env = readEnv({
        PINPOINT_MODE: 'demo',
        SPLITTER_PROVIDER: 'fixture',
        PINPOINT_DATA_DIR: dir,
      });
      const demo = loadDemoData(env.fixturesDir);
      const t3 = new FakeT3Client(demo.fixtures);
      const { sources } = createSources(env, t3, { demo: true });
      service = new PinpointService({
        env,
        t3,
        t3Live: false,
        telegram: new FakeTelegramNotifier(),
        splitter: createNaiveSplitter(),
        decks: new DeckStore(dir),
        reviews: new ReviewStore(dir),
        voice: stubVoice,
        precomputed: demo.precomputed,
        sources,
      });
      await service.start();
      await service.preload();

      const inbox = await service.listInbox();
      const byId = new Map(inbox.items.map((item) => [item.threadId, item]));
      expect(byId.get('auth-refresh-fix')?.app).toBe('t3');
      expect(byId.get('launch-post')?.app).toBe('notion');
      expect(byId.get('draft-priya')?.app).toBe('gmail');
      expect(byId.get('draft-priya')?.summary).toBe('6 lines · 1 needs you');

      const draftDeck = await service.getDeckHttp('draft-priya');
      expect(draftDeck.status).toBe('ready');
      if (draftDeck.status !== 'ready') throw new Error('deck missing');
      expect(draftDeck.deck.points).toHaveLength(6);

      const app = createApp({ service });
      const editResponse = await app.request('/api/edit/draft-priya', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pointId: 'p2', text: 'Net-45, not net-60.' }),
      });
      expect(editResponse.status).toBe(200);
      expect(await editResponse.json()).toMatchObject({
        ok: true,
        after: "We're happy to agree to net-45 payment terms.",
      });

      const pageEdit = await app.request('/api/edit/launch-post', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pointId: 'p4', text: 'Say 10% today.' }),
      });
      expect(await pageEdit.json()).toMatchObject({
        ok: false,
        error: "This item can't be edited here",
      });

      const saved = await service.getDraft('draft-priya');
      expect(saved.notes.find((note) => note.pointId === 'p2')?.after).toBe(
        "We're happy to agree to net-45 payment terms.",
      );

      const sent: SendResult = await service.send('draft-priya');
      expect(sent).toMatchObject({ ok: true, delivered: 'demo-log' });
      expect(sent.receipt?.lines[0]).toMatchObject({
        app: 'gmail',
        text: 'Sent to Priya',
        ok: true,
      });

      const notion = await service.putDraft('launch-post', {
        notes: [{ pointId: 'p4', verdict: 'object', text: 'Not everyone today.' }],
      });
      expect(notion.notes).toHaveLength(1);
      const pageSend = await service.send('launch-post');
      expect(pageSend.receipt?.lines.map((line) => line.text)).toEqual([
        '1 comment on Launch post',
        'Status: Changes requested',
      ]);
      // Demo fixtures stay in the inbox (there is no real page to change status
      // on); the receipt is what proves the notes landed.
      expect(pageSend.ok).toBe(true);
    } finally {
      await service?.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('free-sentence notes on external sources', () => {
  it('uses the offset to choose the exact Notion block for a repeated sentence', async () => {
    const repeated = 'Identical sentence.';
    const {reviews, calls} = fakeNotion({customBlocks: [
      {id:'first-block', text:'  '+repeated}, {id:'second-block',text:repeated+'   '},
    ]});
    const source = new NotionReviewSource({notion:reviews});
    const detail = await source.getSource('notion:page-1');
    const deck = await notionDeck(detail.source);
    const start = detail.source.text.lastIndexOf(repeated);
    const draft: ReviewDraft = {
      threadId:deck.threadId, sourceMessageId:detail.source.sourceMessageId, updatedAt:deck.createdAt,
      seen:[], notes:[{verdict:'object', pointId:`s:${start}-${start+repeated.length}`, quote:repeated, text:'Change only the second'}],
    };
    await source.deliver({thread:notionThread(), deck, draft, source:detail.source, message:''});
    expect(calls.blockComments).toEqual([{blockId:'second-block',text:'"Identical sentence." — Change: Change only the second — via Pinpoint (G2)'}]);
    expect(calls.pageComments).toEqual([]);
  });

  it('fails before writing when a Notion selection crosses blocks, and never falls back to a page comment', async () => {
    const {reviews,calls} = fakeNotion({rejectBlockComment:true});
    const source = new NotionReviewSource({notion:reviews});
    const detail = await source.getSource('notion:page-1');
    const deck = await notionDeck(detail.source);
    const draft = (end: number): ReviewDraft => ({
      threadId:deck.threadId,sourceMessageId:detail.source.sourceMessageId,updatedAt:deck.createdAt,
      seen:[],notes:[{verdict:'note',pointId:`s:0-${end}`,quote:detail.source.text.slice(0,end)}],
    });
    const deliver = (end: number) => source.deliver({thread:notionThread(),deck,draft:draft(end),source:detail.source,message:''});
    await expect(deliver(blocks[0]!.text.length+4)).rejects.toThrow("Can't find the exact Notion block.");
    await expect(deliver(blocks[0]!.text.length)).resolves.toMatchObject({error:'Send unconfirmed. Check Notion.'});
    expect(calls.blockComments).toEqual([]);
    expect(calls.pageComments).toEqual([]);
    expect(calls.statuses).toEqual([]);
  });

  it('edits only the selected occurrence in Gmail using the normal HTTP edit and send paths', async () => {
    const quote = 'The packet is ready.';
    const original = `Hi,\r\n\r\n${quote}  ${quote}\r\n\r\nThanks`;
    const {drafts, calls} = fakeGmail(original);
    const source = new GmailDraftSource({drafts});
    const dir = tempDir();
    const service = new PinpointService({
      env:readEnv({PINPOINT_MODE:'live', PINPOINT_DATA_DIR:dir, T3_PROJECTS:'fixture'}),
      t3:new FakeT3Client([]), t3Live:false, telegram:new FakeTelegramNotifier(), voice:stubVoice,
      splitter:createNaiveSplitter(), decks:new DeckStore(dir), reviews:new ReviewStore(dir), sources:[source],
    });
    try {
      const app = createApp({service});
      await service.preload();
      const id = 'gmail:draft-1';
      const deck = await (await app.request('/api/deck/'+id)).json() as Deck;
      const start = original.lastIndexOf(quote);
      const pointId = `s:${start}-${start+quote.length}`;
      const edit = await app.request('/api/edit/'+id,{
        method:'POST', body:JSON.stringify({pointId, quote, sourceMessageId:deck.sourceMessageId, sourceVersion:deck.sourceVersion,text:'say The package is ready.'}),
      });
      expect(edit.status).toBe(200);
      const response = await edit.json();
      expect(response).toMatchObject({ok:true, before:quote, after:'The package is ready.'});
      expect(response.revision).toEqual(expect.any(String));
      const send = await app.request('/api/review/'+id+'/send',{
        method:'POST',headers:{'idempotency-key':'gmail-edited-fixture'},body:JSON.stringify({sourceVersion:deck.sourceVersion, revision:response.revision}),
      });
      expect(send.status).toBe(200);
      expect(calls.updated).toEqual([original.slice(0,start)+'The package is ready.'+original.slice(start+quote.length)]);
      expect(calls.sent).toBe(1);
    } finally {
      await service.stop();
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });
});
