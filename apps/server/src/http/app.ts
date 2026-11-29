import type { ReviewSendInput } from '../../../../shared/contract.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { HttpError, errorMessage } from '../core/errors.js';
import { askInputSchema, draftInputSchema, editInputSchema, taskInputSchema, threadMessageSchema } from '../core/schemas.js';
import { IDEMPOTENCY_HEADER, messageFailure, messageStatus, validRequestKey } from '../core/thread-message.js';
import { LOCAL_DEVICE, type PinpointService } from '../core/service.js';
import { MAX_PCM_BYTES } from '../voice/wav.js';
import { assertGmailNotSent, gmailSendFailure, GMAIL_CHANGED, GMAIL_OPEN } from '../connectors/gmail.js';
import { GmailDraftSource, withGmailReview } from '../sources/gmail.js';
import { gmailReviews } from './gmailReview.js';
import { DESK_CAPABILITIES_PROBE, REVIEW_WRITE_CAPABILITY, TASK_WRITE_CAPABILITY } from '../relay/protocol.js';
import { CLIENT_UPDATE_CODE, CLIENT_UPDATE_TEXT, reviewWritesReady, sendResultStatus, taskResultStatus, writeRequestKey } from './reviewSafety.js';
import { isAllowedLocalOrigin } from './localAccess.js';
import { MAX_JSON_BYTES, readBodyCapped } from './body.js';

export interface AppDeps {
  service: PinpointService;
}

async function readJson(request: Request): Promise<unknown> {
  let bytes: Buffer;
  try {
    bytes = await readBodyCapped(
      request,
      MAX_JSON_BYTES,
      'JSON body exceeds 256 KB',
    );
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Could not read request body', 'bad_request');
  }
  const text = bytes.toString('utf8');
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON body', 'bad_request');
  }
}

/**
 * "Since you looked" is tracked per device. A direct client sends its own
 * X-Pinpoint-Device UUID; the cloud relay sends `relay-<hash>`; the desk's own
 * app sends nothing and shares one "local" device.
 */
function deviceFrom(request: Request): string {
  const raw = request.headers.get('x-pinpoint-device')?.trim().toLowerCase() ?? '';
  return /^[a-z0-9-]{8,64}$/.test(raw) ? raw : LOCAL_DEVICE;
}

export function createApp(deps: AppDeps): Hono {
  const { service } = deps;
  const app = new Hono();
  const reviews = gmailReviews(service);
  const isLiveDraft = (id: string) => service.env.mode === 'live' && id.startsWith('gmail:');

  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use(
    '*',
    cors({
      origin: (origin) => isAllowedLocalOrigin(origin, service.env) ? origin : undefined,
      allowMethods: ['GET', 'POST', 'PUT', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-Point-Id', 'X-Thread-Id', 'X-Pinpoint-Device', IDEMPOTENCY_HEADER],
      maxAge: 86_400,
    }),
  );

  app.get(DESK_CAPABILITIES_PROBE, (c) =>
    c.json({
      taskWrite: TASK_WRITE_CAPABILITY,
      ...(reviewWritesReady() ? {reviewWrite:REVIEW_WRITE_CAPABILITY} : {}),
    }),
  );

  app.get('/', (c) =>
    c.json({ name: 'pinpoint-server', ok: true, docs: '/api/health' }),
  );

  app.get('/api/health', async (c) => c.json(await service.health()));

  app.get('/api/inbox', async (c) => {
    try {
      return c.json(await service.listInbox(deviceFrom(c.req.raw)));
    } catch (error) {
      throw new HttpError(502, `Could not load inbox: ${errorMessage(error)}`, 't3_error');
    }
  });

  app.get('/api/deck/:threadId', async (c) => {
    const lookup = await service.getDeckHttp(c.req.param('threadId'), deviceFrom(c.req.raw));
    if (lookup.status === 'missing') {
      throw new HttpError(404, 'Unknown thread', 'not_found');
    }
    if (lookup.status === 'pending') {
      return c.json({ pending: true }, 202);
    }
    const id = c.req.param('threadId');
    if (isLiveDraft(id) && lookup.deck.sourceVersion) {
      const source = service.inbox?.sourceFor(id);
      const recipient = source instanceof GmailDraftSource ? source.recipientFor(lookup.deck.sourceMessageId) : undefined;
      if (recipient) return c.json({ ...lookup.deck, recipient });
      // A deck without a verified visible recipient is read-only.
      const { sourceVersion: _unconfirmed, ...readingCopy } = lookup.deck;
      return c.json(readingCopy);
    }
    return c.json(lookup.deck);
  });

  app.post('/api/ask/:threadId', async (c) => {
    const raw = await readJson(c.req.raw);
    const parsed = askInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(
        400,
        `Invalid question${issue ? `: ${issue.path.join('.')} ${issue.message}` : ''}`,
        'bad_request',
      );
    }
    return c.json(
      await service.ask(c.req.param('threadId'), parsed.data.question, deviceFrom(c.req.raw)),
    );
  });

  app.get('/api/thread/:threadId/live', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await service.threadLive(c.req.param('threadId')));
  });

  app.post('/api/thread/:threadId/message', async (c) => {
    const threadId = c.req.param('threadId');
    const key = c.req.header(IDEMPOTENCY_HEADER);
    const parsed = threadMessageSchema.safeParse(await readJson(c.req.raw));
    if (!parsed.success || (key !== undefined && !validRequestKey(key))) {
      return c.json(messageFailure(threadId, 'failed', 'Invalid thread message.'), 400);
    }
    const result = await service.threadMessage(threadId, parsed.data, deviceFrom(c.req.raw), key);
    return c.json(result, messageStatus(result));
  });

  app.post('/api/task', async (c) => {
    const key = writeRequestKey(c.req.raw.headers, false);
    if (!key && service.env.mode === 'live') {
      return c.json({ok:false,code:CLIENT_UPDATE_CODE,error:CLIENT_UPDATE_TEXT},409);
    }
    const raw = await readJson(c.req.raw);
    const parsed = taskInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid task: text is required', 'bad_request');
    }
    const result = await service.task(parsed.data.text, key);
    return c.json(result, taskResultStatus(result));
  });

  app.put('/api/review/:threadId', async (c) => {
    const raw = await readJson(c.req.raw);
    const parsed = draftInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(
        400,
        `Invalid review body${issue ? `: ${issue.path.join('.')} ${issue.message}` : ''}`,
        'bad_request',
      );
    }
    const id = c.req.param('threadId');
    const save = () => service.putDraft(id, parsed.data, deviceFrom(c.req.raw));
    if (!isLiveDraft(id)) return c.json(await save());
    return c.json(await reviews.lock(id, save));
  });

  app.get('/api/review/:threadId', async (c) => {
    const id = c.req.param('threadId');
    const read = () => service.getDraft(id, deviceFrom(c.req.raw));
    return c.json(isLiveDraft(id) ? await reviews.lock(id, read) : await read());
  });

  app.post('/api/edit/:threadId', async (c) => {
    const raw = await readJson(c.req.raw);
    const parsed = editInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(
        400,
        `Invalid edit body${issue ? `: ${issue.path.join('.')} ${issue.message}` : ''}`,
        'bad_request',
      );
    }
    const id = c.req.param('threadId');
    const { pointId, text } = parsed.data;
    const run = () => service.edit(id, pointId, text, parsed.data);
    if (!isLiveDraft(id)) {
      const result = await run();
      return c.json(result, sendResultStatus(result, 200));
    }
    const failure = { ok: false, pointId, before: '', error: GMAIL_CHANGED, code: 'changed' };
    const sourceVersion = parsed.data.sourceVersion;
    if (!sourceVersion) return c.json({ ...failure, error: GMAIL_OPEN, code: 'gmail_format' });
    try {
      return await reviews.lock(id, async () => {
        const result = await withGmailReview({ sourceVersion }, service.env.dataDir, run);
        if (!result.ok) {
          const reply = result.code === 'send_unconfirmed' || result.code === CLIENT_UPDATE_CODE || result.code === 'edit_required'
            ? result : { ...result, ...gmailSendFailure(result.error) };
          return c.json(reply, sendResultStatus(reply, 200));
        }
        return c.json(result);
      });
    } catch (error) {
      if (error instanceof HttpError && (error.code === 'send_unconfirmed' || error.code === CLIENT_UPDATE_CODE)) throw error;
      const safe = gmailSendFailure(error);
      if (safe) return c.json({ ...failure, ...safe });
      throw error;
    }
  });

  app.post('/api/review/:threadId/preview', async (c) => {
    return c.json(await service.preview(c.req.param('threadId'), deviceFrom(c.req.raw)));
  });

  app.post('/api/review/:threadId/send', async (c) => {
    const id = c.req.param('threadId');
    const deviceId = deviceFrom(c.req.raw);
    const requestKey = writeRequestKey(c.req.raw.headers, service.env.mode === 'live');
    if (service.env.mode === 'live' && !reviewWritesReady()) {
      throw new HttpError(409, 'Update Pinpoint on your computer', 'desk_update_required');
    }
    const raw = await readJson(c.req.raw);
    const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const sourceVersion = typeof body.sourceVersion === 'string' && body.sourceVersion.length <= 128
      ? body.sourceVersion : undefined;
    const revision = typeof body.revision === 'string' && body.revision.length <= 128 ? body.revision : undefined;
    if (service.env.mode === 'live' && (body.sourceVersion === undefined || body.revision === undefined)) {
      throw new HttpError(409, CLIENT_UPDATE_TEXT, CLIENT_UPDATE_CODE);
    }
    const options: ReviewSendInput & { deviceId: string; requestKey?: string } = {
      deviceId, requestKey, sourceVersion, revision,
    };
    if (!isLiveDraft(id)) {
      if ((body.sourceVersion !== undefined && !sourceVersion) || (body.revision !== undefined && !revision)) {
        throw new HttpError(400, 'Invalid review confirmation.', 'bad_request');
      }
      const result = await service.send(id, options);
      return c.json(result, sendResultStatus(result));
    }
    const failure = { ok: false as const, delivered: 'gmail' as const, error: GMAIL_CHANGED, code: 'changed' };
    if (!sourceVersion) return c.json(failure);
    if (body.revision !== undefined && !revision) return c.json(failure);
    try {
      return await reviews.lock(id, async () => {
        assertGmailNotSent(service.env.dataDir, id.slice('gmail:'.length));
        // The service checks sourceVersion and revision together with the saved
        // words. The connector verifies that exact confirmed draft independently.
        const result = await withGmailReview({ sourceVersion, revision }, service.env.dataDir,
          () => service.send(id, options), { currentRevision: (draft) => draft.revision });
        const reply = result.ok || result.code === 'send_unconfirmed' || result.code === CLIENT_UPDATE_CODE || result.code === 'edit_required'
          ? result : { ...result, ...gmailSendFailure(result.error) };
        return c.json(reply, sendResultStatus(reply, 200));
      });
    } catch (error) {
      if (error instanceof HttpError && (error.code === 'send_unconfirmed' || error.code === CLIENT_UPDATE_CODE)) throw error;
      const safe = gmailSendFailure(error);
      if (safe) return c.json({ ...failure, ...safe });
      throw error;
    }
  });

  app.post('/api/voice', async (c) => {
    let bytes: Buffer;
    try {
      bytes = await readBodyCapped(
        c.req.raw,
        MAX_PCM_BYTES,
        'Audio exceeds 25 seconds',
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'Could not read audio body', 'bad_request');
    }
    if (bytes.length === 0) throw new HttpError(400, 'Empty audio body', 'bad_request');
    return c.json(
      await service.transcribe(bytes, {
        threadId: c.req.header('x-thread-id') || undefined,
        pointId: c.req.header('x-point-id') || undefined,
      }),
    );
  });

  app.post('/api/phone/:threadId/:pointId', async (c) => {
    return c.json(
      await service.phone(c.req.param('threadId'), c.req.param('pointId')),
    );
  });

  app.notFound((c) => c.json({ error: 'Not found', code: 'not_found' }, 404));

  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json(
        { error: error.message, code: error.code },
        error.status as ContentfulStatusCode,
      );
    }
    console.error(`[http] unhandled error: ${errorMessage(error)}`);
    return c.json({ error: 'Internal server error', code: 'internal' }, 500);
  });

  return app;
}
