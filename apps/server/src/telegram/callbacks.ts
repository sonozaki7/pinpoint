// Inline button callbacks.
//
//   agree:<threadId>       "✅ Agree all" on an agent card -> approve the whole plan
//   ans:<threadId>:<index> one option of a question card -> same answer path as the glasses
//   approve:<threadId>     "✅ Approve" on a Notion card -> set the page status to Approved
//   mail / mailsend / mailcancel: versioned Gmail review and confirmation.
import { createHash, randomBytes } from 'node:crypto';
import { GMAIL_CHANGED, GMAIL_OPEN, GMAIL_UNCONFIRMED, gmailSendFailure } from '../connectors/gmail.js';
import { HttpError, errorMessage } from '../core/errors.js';
import {
  AGREED_FIRST_LINE,
  answeredFirstLine,
  renderCard,
  sendConfirmText,
  type TopicStatus,
} from './format.js';
import type { JsonStateStore, MailConfirmation, TopicRecord } from './store.js';
import type { TelegramMessage, TelegramTransport } from './transport.js';

export const AGREE_PREFIX = 'agree:';
export const ANSWER_PREFIX = 'ans:';
export const APPROVE_PREFIX = 'approve:';
export const MAIL_PREFIX = 'mail:';
export const MAIL_SEND_PREFIX = 'mailsend:';
export const MAIL_CANCEL_PREFIX = 'mailcancel:';

export const PROTECTED_REVIEW_PREFIX = 'rv1:';
export type ReviewButton = 'agree' | 'approve' | 'answer';
export function reviewButtonRef(
  threadId: string, version: string, kind: ReviewButton, index?: number, selection?: readonly [string, string],
): string {
  return createHash('sha256').update(JSON.stringify([threadId, version, kind, index, selection]))
    .digest().subarray(0, 16).toString('base64url');
}

export interface MailPreview {
  revision: string;
  recipient: string;
  subject: string;
  body: string;
}

export function mailOfferRef(threadId: string, messageId: string, sourceVersion: string): string {
  return createHash('sha256').update(JSON.stringify([threadId,messageId,sourceVersion]))
    .digest().subarray(0,16).toString('base64url');
}

export interface CallbackDeps {
  protectedReviewCallbacks?: boolean;
  chatId: string;
  transport: TelegramTransport;
  store: JsonStateStore;
  /** Called with the thread id; the server's AgreeAllHook also accepts a bare id. */
  onAgreeAll(threadId: string, requestKey?: string, sourceVersion?: string): Promise<void>;
  /** Same path the glasses use to answer a question; only present when the server wired it. */
  onAnswer?(threadId: string, pointId: string, option: string, requestKey?: string, sourceVersion?: string): Promise<void>;
  /** Approve a Notion page (send an empty review so its status becomes Approved). */
  onApprove?(threadId: string, requestKey?: string, sourceVersion?: string): Promise<void>;
  allowedUserIds?: ReadonlySet<string>;
  onCheckMail?(id: string, messageId: string, sourceVersion: string): Promise<MailPreview>;
  onSend?(id: string, messageId: string, sourceVersion: string, requestKey: string, revision: string): Promise<void>;
  /** Change the topic icon/name (needs you / done / failed). */
  setTopicStatus(record: TopicRecord, status: TopicStatus): Promise<void>;
  nowIso(): string;
}

export interface CallbackQueryRef {
  id: string;
  data?: string;
  userId?: string;
  message?: { chatId: string; id: number };
}

export async function handleCallbackQuery(deps: CallbackDeps, query: CallbackQueryRef): Promise<void> {
  const data = query.data ?? '';
  if ([MAIL_PREFIX, MAIL_SEND_PREFIX, MAIL_CANCEL_PREFIX].some((prefix) => data.startsWith(prefix))) {
    if (!deps.allowedUserIds?.size || !deps.onCheckMail || !deps.onSend) return mailAnswer(deps, query, GMAIL_OPEN);
    if (query.message?.chatId !== deps.chatId) return mailAnswer(deps, query, 'This button is not available here.');
    if (!query.userId || !deps.allowedUserIds.has(query.userId)) {
      return mailAnswer(deps, query, 'This button is not available to you.');
    }
    if (data.startsWith(MAIL_PREFIX)) return openMail(deps,query,data.slice(MAIL_PREFIX.length));
    const send = data.startsWith(MAIL_SEND_PREFIX);
    return finishMail(deps,query,data.slice((send?MAIL_SEND_PREFIX:MAIL_CANCEL_PREFIX).length),send);
  }
  if (deps.allowedUserIds && (!query.userId || !deps.allowedUserIds.has(query.userId))) {
    return mailAnswer(deps, query, 'This button is not available to you.');
  }
  if (deps.protectedReviewCallbacks) {
    if (data.startsWith(PROTECTED_REVIEW_PREFIX)) {
      if (query.message?.chatId !== deps.chatId) return mailAnswer(deps, query, 'This button is not available here.');
      return handleProtectedReview(deps, query, data.slice(PROTECTED_REVIEW_PREFIX.length));
    }
    if ([AGREE_PREFIX, ANSWER_PREFIX, APPROVE_PREFIX].some((prefix) => data.startsWith(prefix))) {
      return mailAnswer(deps, query, 'This review button is out of date. Open the current review.');
    }
  }
  if (data.startsWith(AGREE_PREFIX)) {
    await handleAgree(deps, query, data.slice(AGREE_PREFIX.length));
    return;
  }
  if (data.startsWith(ANSWER_PREFIX)) {
    await handleAnswer(deps, query, data.slice(ANSWER_PREFIX.length));
    return;
  }
  if (data.startsWith(APPROVE_PREFIX)) {
    await handleApprove(deps, query, data.slice(APPROVE_PREFIX.length));
    return;
  }
  await deps.transport
    .call('answerCallbackQuery', { callback_query_id: query.id, text: 'Unknown action' })
    .catch(() => undefined);
}


function telegramRequestKey(id: string): string {
  return /^[A-Za-z0-9._:-]{1,125}$/.test(id) ? `tg:${id}` :
    `tg:${createHash('sha256').update(id).digest('hex')}`;
}

function reviewUnconfirmed(record: TopicRecord): string {
  return record.app === 'notion' ? 'Send unconfirmed. Check Notion.' : 'Send unconfirmed. Check T3.';
}

async function removeReviewButtons(deps: CallbackDeps, record: TopicRecord): Promise<void> {
  await ignoreNotModified(deps.transport.call('editMessageReplyMarkup', {
    chat_id: record.chatId, message_id: record.headerMessageId,
    reply_markup: { inline_keyboard: [] },
  })).catch(() => undefined);
}

async function handleProtectedReview(deps: CallbackDeps, query: CallbackQueryRef, payload: string): Promise<void> {
  const match = /^(agree|approve|answer):([A-Za-z0-9_-]{22})(?::(\d{1,3}))?$/.exec(payload);
  const stale = 'This review button is out of date. Open the current review.';
  if (!match) return mailAnswer(deps, query, stale);
  const kind = match[1] as ReviewButton;
  const index = match[3] === undefined ? undefined : Number(match[3]);
  if ((kind === 'answer') !== (index !== undefined)) return mailAnswer(deps, query, stale);
  const requestKey = telegramRequestKey(query.id);
  const claimed = await deps.store.update((state) => {
    const record = Object.values(state.topics).find((candidate) =>
      candidate.chatId === query.message?.chatId && candidate.headerMessageId === query.message?.id &&
      candidate.sourceVersion && (kind === 'approve' ? candidate.app === 'notion' : !candidate.app || candidate.app === 't3') &&
      reviewButtonRef(candidate.threadId, candidate.sourceVersion, kind, index,
        index !== undefined && candidate.answerPointId && candidate.answerOptions?.[index]
          ? [candidate.answerPointId, candidate.answerOptions[index]] : undefined) === match[2]);
    if (!record?.sourceVersion) return {};
    const prior = record.reviewAction;
    if (prior?.sourceVersion === record.sourceVersion) {
      return {replay:{...record}, text:prior.text ?? reviewUnconfirmed(record), code:prior.code};
    }
    const option = index === undefined ? undefined : record.answerOptions?.[index];
    const pointId = record.answerPointId;
    if ((kind === 'answer' && (!option || !pointId || !deps.onAnswer)) ||
        (kind === 'approve' && !deps.onApprove)) return {};
    if (record.status === 'done') return {};
    record.reviewAction = { sourceVersion:record.sourceVersion, requestKey };
    return {record:{...record}, sourceVersion:record.sourceVersion, option, pointId};
  });
  if (claimed.replay) {
    if (!claimed.code || claimed.code === 'send_unconfirmed') await removeReviewButtons(deps, claimed.replay);
    return mailAnswer(deps, query, claimed.text);
  }
  if (!claimed.record || !claimed.sourceVersion) return mailAnswer(deps, query, stale);
  const {record, sourceVersion, option, pointId} = claimed;
  let text = kind === 'approve' ? 'Approved' : kind === 'answer' ? 'Answer sent' : 'Agreed — sent to T3';
  let code = 'ok';
  try {
    if (kind === 'approve') await deps.onApprove!(record.threadId, requestKey, sourceVersion);
    else if (kind === 'answer') await deps.onAnswer!(record.threadId, pointId!, option!, requestKey, sourceVersion);
    else await deps.onAgreeAll(record.threadId, requestKey, sourceVersion);
  } catch (error) {
    code = error instanceof HttpError && error.code ? error.code : 'send_unconfirmed';
    text = error instanceof HttpError && error.code ? error.message : reviewUnconfirmed(record);
  }
  try {
    await deps.store.update((state) => {
      const action = state.topics[record.threadId]?.reviewAction;
      if (action?.requestKey === requestKey) Object.assign(action, {text, code});
    });
  } catch {
    text = reviewUnconfirmed(record);
    code = 'send_unconfirmed';
  }
  await mailAnswer(deps, query, text);
  const current = (await deps.store.get()).topics[record.threadId];
  if (current?.sourceVersion !== sourceVersion || current.headerMessageId !== record.headerMessageId) return;
  if (code !== 'ok') {
    await removeReviewButtons(deps, current);
    return;
  }
  if (kind === 'agree' || kind === 'answer') {
    await markCardReviewed(deps, current, kind === 'agree' ? AGREED_FIRST_LINE : answeredFirstLine(option!));
    await setStatus(deps, current, 'done');
  } else {
    await removeReviewButtons(deps, current);
  }
}

async function handleAgree(deps: CallbackDeps, query: CallbackQueryRef, threadId: string): Promise<void> {
  try {
    await deps.onAgreeAll(threadId);
  } catch (error) {
    console.error(`[telegram] onAgreeAll failed: ${errorMessage(error)}`);
    await deps.transport
      .call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Could not reach T3. Try again.',
        show_alert: true,
      })
      .catch(() => undefined);
    return;
  }

  const record = await updateRecord(deps, threadId, (next) => {
    next.agreedAt = deps.nowIso();
  });
  await deps.transport
    .call('answerCallbackQuery', { callback_query_id: query.id, text: 'Agreed — sent to T3' })
    .catch(() => undefined);

  if (!record) return;
  await markCardReviewed(deps, record, AGREED_FIRST_LINE);
  await setStatus(deps, record, 'done');
}

async function handleAnswer(deps: CallbackDeps, query: CallbackQueryRef, payload: string): Promise<void> {
  const splitAt = payload.lastIndexOf(':');
  const threadId = splitAt >= 0 ? payload.slice(0, splitAt) : payload;
  const index = Number.parseInt(splitAt >= 0 ? payload.slice(splitAt + 1) : '', 10);

  const state = await deps.store.get();
  const record = state.topics[threadId];
  const option = record?.answerOptions?.[index];
  const pointId = record?.answerPointId;
  if (!record || !option || !pointId || !deps.onAnswer) {
    await deps.transport
      .call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Answering from Telegram is not set up. Use your G2.',
      })
      .catch(() => undefined);
    return;
  }

  try {
    await deps.onAnswer(threadId, pointId, option);
  } catch (error) {
    console.error(`[telegram] onAnswer failed: ${errorMessage(error)}`);
    await deps.transport
      .call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Could not send that answer. Try again.',
        show_alert: true,
      })
      .catch(() => undefined);
    return;
  }

  await deps.transport
    .call('answerCallbackQuery', { callback_query_id: query.id, text: 'Answer sent' })
    .catch(() => undefined);

  // The review path already removed the buttons and set the topic done. Show the
  // answer on the card itself so the topic reads correctly at a glance.
  const fresh = (await deps.store.get()).topics[threadId];
  if (!fresh) return;
  await markCardReviewed(deps, fresh, answeredFirstLine(option));
  await setStatus(deps, fresh, 'done');
}

async function handleApprove(deps: CallbackDeps, query: CallbackQueryRef, threadId: string): Promise<void> {
  if (!deps.onApprove) {
    await deps.transport
      .call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Approving from Telegram is not set up. Use your G2.',
      })
      .catch(() => undefined);
    return;
  }
  try {
    await deps.onApprove(threadId);
  } catch (error) {
    console.error(`[telegram] onApprove failed: ${errorMessage(error)}`);
    await deps.transport
      .call('answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Could not approve that page. Try again.',
        show_alert: true,
      })
      .catch(() => undefined);
    return;
  }
  await deps.transport
    .call('answerCallbackQuery', { callback_query_id: query.id, text: 'Approved' })
    .catch(() => undefined);
}

async function mailAnswer(deps: CallbackDeps, query: CallbackQueryRef, text: string): Promise<void> {
  await deps.transport.call('answerCallbackQuery', {
    callback_query_id: query.id, text, show_alert: true,
  }).catch(() => undefined);
}

const MAIL_REF = /^[A-Za-z0-9_-]{22}$/;
const MAIL_TTL = 15 * 60_000;
const mailFresh = (confirmation: MailConfirmation, now: number, ttl = MAIL_TTL) =>
  now >= confirmation.createdAt && now - confirmation.createdAt < ttl;

function mailError(error: unknown, fallback: string): string {
  if (error instanceof HttpError && ['send_unconfirmed','client_update_required','edit_required'].includes(error.code)) {
    return error.message;
  }
  return gmailSendFailure(error)?.error ?? fallback;
}

function offersMail(record: TopicRecord, query: CallbackQueryRef, ref: string): boolean {
  return record.app === 'gmail' && record.chatId === query.message?.chatId &&
    record.headerMessageId === query.message?.id && Boolean(record.sourceMessageId && record.sourceVersion &&
      mailOfferRef(record.threadId,record.sourceMessageId,record.sourceVersion) === ref);
}

async function retireMail(deps: CallbackDeps, record: TopicRecord): Promise<void> {
  if (record.headerMessageId === undefined) return;
  await ignoreNotModified(deps.transport.call('editMessageReplyMarkup',{
    chat_id:record.chatId,message_id:record.headerMessageId,
    reply_markup:{inline_keyboard:record.targetLink ? [[{text:'📄 Read draft',url:record.targetLink}]] : []},
  })).catch(() => undefined);
}

async function openMail(deps: CallbackDeps, query: CallbackQueryRef, ref: string): Promise<void> {
  if (!MAIL_REF.test(ref)) return mailAnswer(deps,query,GMAIL_OPEN);
  const card = Object.values((await deps.store.get()).topics).find((record)=>offersMail(record,query,ref));
  if (!card) return mailAnswer(deps,query,GMAIL_CHANGED);
  const version = card.sourceMessageId!;
  const sourceVersion = card.sourceVersion!;
  let preview: MailPreview;
  try { preview = await deps.onCheckMail!(card.threadId,version,sourceVersion); }
  catch (error) { return mailAnswer(deps,query,mailError(error,'Could not check the draft. Open Gmail.')); }
  if (!preview?.revision || !preview.recipient) return mailAnswer(deps,query,GMAIL_CHANGED);
  const text = `${sendConfirmText(preview.recipient)}

Subject: ${preview.subject}

${preview.body}`;
  if (text.length > 4096) return mailAnswer(deps,query,GMAIL_OPEN); // Never approve a truncated message.
  const confirmation: MailConfirmation = {
    ref:randomBytes(16).toString('base64url'),version,sourceVersion,revision:preview.revision,
    userId:query.userId!,status:'creating',createdAt:Date.parse(deps.nowIso()),
  };
  const offered = await deps.store.update((state)=>{
    const current = state.topics[card.threadId];
    if (!current || !offersMail(current,query,ref)) return GMAIL_CHANGED;
    const old = current.mailConfirmation;
    if (old?.status === 'sending' || old?.outcome === GMAIL_UNCONFIRMED) return GMAIL_UNCONFIRMED;
    if (current.mailSendClosed) return 'Draft already sent.';
    if (old && old.version === version && old.revision === preview.revision &&
        ((old.status === 'ready' && mailFresh(old,confirmation.createdAt)) ||
          (old.status === 'creating' && mailFresh(old,confirmation.createdAt,60_000)))) return 'Confirm on the phone';
    current.mailConfirmation = confirmation;
    return null;
  });
  if (offered) return mailAnswer(deps,query,offered);
  try {
    const message = await deps.transport.call<TelegramMessage>('sendMessage',{
      chat_id:card.chatId,message_thread_id:card.topicId,text,disable_notification:true,
      link_preview_options:{is_disabled:true},
      reply_markup:{inline_keyboard:[[
        {text:'Send',callback_data:MAIL_SEND_PREFIX+confirmation.ref},
        {text:'Cancel',callback_data:MAIL_CANCEL_PREFIX+confirmation.ref},
      ]]},
    });
    await deps.store.update((state)=>{
      const pending=state.topics[card.threadId]?.mailConfirmation;
      if(pending?.ref===confirmation.ref){pending.status='ready';pending.messageId=message.message_id;}
    });
    await mailAnswer(deps,query,'Confirm on the phone');
  } catch {
    // No persisted message ID means even a delivered confirmation cannot send.
    await mailAnswer(deps,query,'Could not open confirmation. Nothing sent.');
  }
}

async function finishMail(deps: CallbackDeps, query: CallbackQueryRef, ref: string, send: boolean): Promise<void> {
  if (!MAIL_REF.test(ref)) return mailAnswer(deps,query,GMAIL_OPEN);
  const claimed = await deps.store.update((state)=>{
    const record=Object.values(state.topics).find((topic)=>topic.app==='gmail' &&
      topic.chatId===query.message?.chatId && topic.mailConfirmation?.ref===ref &&
      topic.mailConfirmation?.messageId===query.message?.id);
    const pending=record?.mailConfirmation;
    if (!record || !pending) return {error:GMAIL_CHANGED};
    if (pending.userId!==query.userId) return {error:'This confirmation belongs to another user.'};
    if (pending.status==='sending') return {error:GMAIL_UNCONFIRMED,record:{...record},interrupted:true};
    if (pending.status==='finished') return {error:pending.outcome ?? GMAIL_CHANGED};
    if (pending.status!=='ready' || !pending.revision || !mailFresh(pending,Date.parse(deps.nowIso())) ||
        record.mailSendClosed || record.sourceMessageId!==pending.version || record.sourceVersion!==pending.sourceVersion) {
      return {error:GMAIL_CHANGED};
    }
    pending.status=send?'sending':'finished';
    if(send) pending.requestKey=telegramRequestKey(query.id);
    else pending.outcome='Cancelled — nothing sent.';
    return {record:{...record},pending:{...pending}};
  });
  if (claimed.interrupted && claimed.record) {
    await ignoreNotModified(deps.transport.call('editMessageReplyMarkup',{
      chat_id:claimed.record.chatId,message_id:query.message!.id,reply_markup:{inline_keyboard:[]},
    })).catch(()=>undefined);
    await retireMail(deps,claimed.record);
  }
  if (!claimed.pending || !claimed.record) return mailAnswer(deps,query,claimed.error ?? GMAIL_CHANGED);
  const {record,pending}=claimed;
  let result=pending.outcome ?? GMAIL_CHANGED;
  if (send) {
    try {
      await deps.onSend!(record.threadId,pending.version,pending.sourceVersion,pending.requestKey!,pending.revision!);
      result='Sent';
    } catch (error) { result=mailError(error,GMAIL_UNCONFIRMED); }
    try {
      await deps.store.update((state)=>{
        const current=state.topics[record.threadId];
        if(current?.mailConfirmation?.ref===ref){
          current.mailConfirmation.status='finished';
          current.mailConfirmation.outcome=result;
          if (result==='Sent' || result===GMAIL_UNCONFIRMED || result==='Draft already sent.') current.mailSendClosed=true;
        }
      });
    } catch { result=GMAIL_UNCONFIRMED; }
  }
  await mailAnswer(deps,query,result);
  await ignoreNotModified(deps.transport.call('editMessageText',{
    chat_id:record.chatId,message_id:pending.messageId,text:result,reply_markup:{inline_keyboard:[]},
  })).catch(()=>undefined);
  if (result==='Sent' || result===GMAIL_UNCONFIRMED || result==='Draft already sent.') await retireMail(deps,record);
  if (result==='Sent') await setStatus(deps,record,'done');
}

async function markCardReviewed(
  deps: CallbackDeps,
  record: TopicRecord,
  firstLine: string,
): Promise<void> {
  if (record.headerMessageId === undefined) return;
  const text = renderCard({
    firstLine,
    titleLine: record.cardTitleLine ?? record.title,
    points: record.cardLines ?? [],
  });
  const chatId = record.chatId || deps.chatId;
  await ignoreNotModified(
    deps.transport.call('editMessageText', {
      chat_id: chatId,
      message_id: record.headerMessageId,
      text,
    }),
  );
  await ignoreNotModified(
    deps.transport.call('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: record.headerMessageId,
      reply_markup: { inline_keyboard: [] },
    }),
  );
  await updateRecord(deps, record.threadId, (next) => {
    next.headerText = text;
    delete next.cardKeyboardKey;
    delete next.answerOptions;
    delete next.answerPointId;
  });
}

async function setStatus(deps: CallbackDeps, record: TopicRecord, status: TopicStatus): Promise<void> {
  try {
    await deps.setTopicStatus(record, status);
  } catch (error) {
    console.error(`[telegram] could not set topic ${status}: ${errorMessage(error)}`);
  }
  await updateRecord(deps, record.threadId, (next) => {
    next.status = status;
  });
}

async function updateRecord(
  deps: CallbackDeps,
  threadId: string,
  mutate: (record: TopicRecord) => void,
): Promise<TopicRecord | undefined> {
  return deps.store.update((state) => {
    const record = state.topics[threadId];
    if (!record) return undefined;
    mutate(record);
    record.updatedAt = deps.nowIso();
    return record;
  });
}

/** Editing a card that already shows the wanted state is success, not a failure. */
async function ignoreNotModified(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const description = error instanceof Error ? error.message : String(error);
    if (!/message is not modified/i.test(description)) throw error;
  }
}
