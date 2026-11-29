import { GMAIL_CHANGED } from '../connectors/gmail.js';
import { HttpError } from '../core/errors.js';
import type { PinpointService } from '../core/service.js';

/** Serialize Gmail save, edit, and confirmed sends across phone and glasses. */
class GmailReviews {
  private readonly active = new Set<string>();

  async lock<T>(id: string, run: () => Promise<T>): Promise<T> {
    if (this.active.has(id)) throw new HttpError(409, GMAIL_CHANGED, 'changed');
    this.active.add(id);
    try { return await run(); } finally { this.active.delete(id); }
  }
}

const workspaces = new WeakMap<PinpointService, GmailReviews>();

export function gmailReviews(service: PinpointService): GmailReviews {
  let state = workspaces.get(service);
  if (!state) {
    state = new GmailReviews();
    workspaces.set(service, state);
  }
  return state;
}
