import * as core from '../core/service.js';
import { HttpError } from '../core/errors.js';
import { IDEMPOTENCY_HEADER, validRequestKey } from '../core/thread-message.js';

export const CLIENT_UPDATE_TEXT = 'Update Pinpoint on your glasses';
export const CLIENT_UPDATE_CODE = 'client_update_required';

/** Do not infer safety from a package version, settings, or the supplied request. */
export function reviewWritesReady(): boolean {
  return (core as { REVIEW_WRITE_SAFETY_VERSION?: unknown }).REVIEW_WRITE_SAFETY_VERSION === 1;
}

export function sendResultStatus(result: { ok: boolean; code?: string }, otherFailure: 200 | 502 = 502) {
  if (result.ok) return 200;
  if (result.code === CLIENT_UPDATE_CODE || result.code === 'edit_required') return 409;
  if (result.code === 'send_unconfirmed') return 502;
  return otherFailure;
}

/** Fetch joins duplicate custom headers with a comma, which is never valid in a key. */
export function writeRequestKey(headers: Headers, required: boolean): string | undefined {
  const key = headers.get(IDEMPOTENCY_HEADER);
  if (key !== null && !validRequestKey(key)) throw new HttpError(400, 'Invalid request key.', 'bad_request');
  if (key === null && required) throw new HttpError(409, CLIENT_UPDATE_TEXT, CLIENT_UPDATE_CODE);
  return key ?? undefined;
}

export function taskResultStatus(result: {ok:boolean; code?:string}) {
  if (!result.ok && result.code === 'changed') return 409;
  if (!result.ok && result.code === 'not_allowed') return 403;
  return sendResultStatus(result);
}
