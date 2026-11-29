import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { getConnInfo } from '@hono/node-server/conninfo';
import { DEVICE_HEADER, SAMPLE_HEADER, TOKEN_HEADER, type PairResult } from '../../../../shared/contract.js';
import { cloudClientIp, nginxProxyPeers } from '../cloud/clientIp.js';
import { normalizeDeviceId, deviceHash } from '../cloud/device.js';
import {
  DeskOfflineError,
  DeskDeliveryUncertainError,
  DeskTimeoutError,
  RelayProtocolError,
  RelayTooLargeError,
  type DeskPresence,
  type DeskHub,
} from '../cloud/deskHub.js';
import {
  CLOUD_DEVICE_REQUESTS_PER_MINUTE,
  CLOUD_FAILED_AUTH_PER_MINUTE,
  CLOUD_IP_REQUESTS_PER_MINUTE,
  CLOUD_PAIRED_LIVE_IP_PER_MINUTE,
  CLOUD_SAMPLE_LIVE_IP_PER_MINUTE,
  CLOUD_SAMPLE_TRAFFIC_PER_MINUTE,
  CLOUD_MAX_AUDIO_BYTES,
  CLOUD_VOICE_REQUESTS_PER_MINUTE,
  CLOUD_THREAD_LIVE_PER_MINUTE,
  CLOUD_THREAD_MESSAGES_PER_MINUTE,
} from '../cloud/limits.js';
import { FixedWindowRateLimiter, type RateLimitDecision } from '../cloud/rateLimit.js';
import type { CloudService } from '../cloud/service.js';
import type { DeviceWorkspace } from '../cloud/workspace.js';
import { HttpError, errorMessage } from '../core/errors.js';
import { askInputSchema, draftInputSchema, editInputSchema, reviewDraftSchema, taskInputSchema, threadMessageSchema } from '../core/schemas.js';
import { IDEMPOTENCY_HEADER, messageFailure, messageStatus, validRequestKey } from '../core/thread-message.js';
import { parsePersona } from '../cloud/sample.js';
import {
  RELAY_MAX_BYTES,
  REVIEW_WRITE_CAPABILITY,
  TASK_WRITE_CAPABILITY,
  isDeviceToken,
  newRequestId,
  type DeskCapability,
  type RelayRequest,
  type RelayResponse,
} from '../relay/protocol.js';
import { matchApiPath, relayMayWrite, unconfirmedRelayResult } from '../relay/routes.js';
import { isFreeSentence } from '../core/sentences.js';
import { CLIENT_UPDATE_CODE, CLIENT_UPDATE_TEXT, writeRequestKey } from './reviewSafety.js';
import { MAX_CLOUD_JSON_BYTES, readBodyCapped, readJsonBody } from './body.js';

export interface CloudAppDeps {
  cloud: CloudService;
  /** Opt in only for the verified nginx ingress. */
  nginxProxy?: string;
  /** Test hook: one line per request. Defaults to console.info. */
  log?: (line: string) => void;
}

type CloudVariables = { Variables: { deviceId: string; clientIp: string } };

const UPDATE_DESK = 'Update Pinpoint on your computer';
function socketIp(c: Context, peers: ReadonlySet<string>): string {
  let remote: string | undefined;
  try { remote = getConnInfo(c).remote.address; } catch { /* in-process app tests */ }
  return cloudClientIp(remote, peers, c.req.header('x-real-ip'), c.req.header('cf-connecting-ip'));
}

function requestTarget(c: Context): string | undefined {
  // Node's Request URL normalizes dot segments. Check the actual target too,
  // before a normalized path could be interpreted as a different endpoint.
  const incoming = c.env?.server?.incoming ?? c.env?.incoming;
  const url = new URL(c.req.url);
  if (incoming && typeof incoming.url === 'string') {
    const raw = incoming.url.split('?')[0];
    if (raw !== url.pathname) return undefined;
  }
  return url.pathname;
}

function tooMany(decision: RateLimitDecision): HttpError {
  return new HttpError(
    429,
    'Too many requests',
    'rate_limited',
    { 'Retry-After': String(Math.max(1, decision.retryAfterSeconds ?? 1)) },
  );
}

function tokenHeader(c: Context): string | null {
  const value = c.req.header(TOKEN_HEADER)?.trim() ?? '';
  return isDeviceToken(value) ? value : null;
}

function workspaceFor(c: Context<CloudVariables>, cloud: CloudService): DeviceWorkspace {
  return cloud.workspaceFor(c.get('deviceId'), parsePersona(c.req.header(SAMPLE_HEADER)));
}

function relayError(error: unknown): HttpError {
  if (error instanceof DeskOfflineError || error instanceof DeskDeliveryUncertainError) {
    return new HttpError(503, error.message, 'desk_offline');
  }
  if (error instanceof DeskTimeoutError) {
    return new HttpError(504, error.message, 'desk_timeout');
  }
  if (error instanceof RelayTooLargeError) {
    return new HttpError(502, error.message, 'desk_too_large');
  }
  if (error instanceof RelayProtocolError) {
    return new HttpError(502, error.message, 'desk_bad_response');
  }
  return new HttpError(502, 'Your desk could not answer. Try again.', 'desk_error');
}

function updateRequired(): HttpError {
  return new HttpError(409, UPDATE_DESK, 'desk_update_required');
}

function hasSentenceMarker(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 1) return false;
  const data = value as { pointId?: unknown; notes?: unknown };
  return (typeof data.pointId === 'string' && isFreeSentence(data.pointId)) ||
    (Array.isArray(data.notes) && data.notes.some((note) => hasSentenceMarker(note, depth + 1)));
}

function decodeJson(body: Buffer): unknown {
  const text = body.toString('utf8');
  try { return text.trim() ? JSON.parse(text) : {}; }
  catch { throw new HttpError(400, 'Invalid JSON body', 'bad_request'); }
}

/** The legacy schema keeps note point IDs, even though it drops the quote field. */
function assertLegacyReview(response: RelayResponse, threadId: string): void {
  if (response.status === 404) throw new HttpError(404, 'Unknown thread', 'not_found');
  let payload: unknown;
  try { payload = decodeJson(Buffer.from(response.bodyBase64, 'base64')); }
  catch { throw new HttpError(502, 'Could not check the saved review', 'desk_bad_response'); }
  if (response.status !== 200 || !reviewDraftSchema.safeParse(payload).success ||
      (payload as { threadId: unknown }).threadId !== threadId) {
    throw new HttpError(502, 'Could not check the saved review', 'desk_bad_response');
  }
  if (hasSentenceMarker(payload)) throw updateRequired();
}

async function relayToDesk(
  c: Context<CloudVariables>,
  desk: DeskHub,
  presence: DeskPresence,
  path: string,
  template: string,
  token: string,
): Promise<Response> {
  const { deskId } = presence;
  const method = c.req.method;
  const segments = path.split('/');
  const id = segments[3] ? decodeURIComponent(segments[3]) : '';
  const mayWrite = relayMayWrite(method, template);
  const connection = desk.connection(deskId);
  const offlineWrite = () => new HttpError(503, 'Desk offline. Nothing sent.', 'desk_offline');
  if (!connection) throw mayWrite ? offlineWrite() : new DeskOfflineError();

  const review = template.startsWith('/api/review/') || template === '/api/edit/:threadId';
  if (review && method !== 'GET' && !connection.capabilities.has(REVIEW_WRITE_CAPABILITY)) throw updateRequired();

  let capability: DeskCapability | undefined;
  if (template === '/api/thread/:threadId/live') capability = 'thread-live:v1';
  if (template === '/api/thread/:threadId/message') capability = 'thread-message:v1';
  if (template === '/api/phone/:threadId/:pointId' && isFreeSentence(decodeURIComponent(segments[4]!))) {
    capability = 'sentence-review:v1';
  }
  if (capability && !connection.capabilities.has(capability)) {
    if (capability === 'thread-message:v1') {
      return c.json(messageFailure(id, 'unsupported', UPDATE_DESK), 409, { 'Cache-Control': 'no-store' });
    }
    throw updateRequired();
  }

  if (template === '/api/task' && !connection.capabilities.has(TASK_WRITE_CAPABILITY)) throw updateRequired();
  const key = writeRequestKey(c.req.raw.headers, template === '/api/review/:threadId/send');
  if (template === '/api/task' && !key) return c.json({ok:false,code:CLIENT_UPDATE_CODE,error:CLIENT_UPDATE_TEXT},409);
  const body = method === 'GET' ? Buffer.alloc(0) :
    await readBodyCapped(c.req.raw, RELAY_MAX_BYTES, 'Request body exceeds 2 MB');
  if (template === '/api/thread/:threadId/message' &&
      !connection.capabilities.has(REVIEW_WRITE_CAPABILITY) &&
      (decodeJson(body) as { intent?: unknown } | null)?.intent === 'approve') throw updateRequired();

  const gmailWrite = review && method !== 'GET' && /^gmail:/i.test(id);
  if (gmailWrite && !connection.capabilities.has('safe-gmail-send:v1')) throw updateRequired();

  const request: RelayRequest = {
    id: newRequestId(),
    ...(key ? { idempotencyKey: key } : {}),
    method,
    path,
    query: new URL(c.req.url).search.slice(1),
    ...(c.req.header('content-type') ? { contentType: c.req.header('content-type')! } : {}),
    device: createHash('sha256').update(c.get('deviceId')).digest('hex').slice(0, 16),
    bodyBase64: body.toString('base64'),
  };
  const forward = (request: RelayRequest) => {
    // The pairing can also change while the body or a compatibility check is read.
    if (desk.check(c.get('deviceId'), token)?.deskId !== deskId) {
      throw new HttpError(401, 'Pair this phone again', 'unauthorized');
    }
    return desk.relay(deskId, request, connection.generation);
  };
  const checkBeforeWrite = async (check: RelayRequest) => {
    try { return await forward(check); }
    catch (error) {
      if (error instanceof DeskOfflineError) throw offlineWrite();
      if (error instanceof HttpError) throw error;
      throw new HttpError(error instanceof DeskTimeoutError ? 504 : 502,
        'Could not check the desk. Nothing sent.', 'desk_check_failed');
    }
  };
  const legacyReview = review && !connection.capabilities.has('sentence-review:v1');
  if (legacyReview && method !== 'GET') {
    if (hasSentenceMarker(decodeJson(body))) throw updateRequired();
    const current = await checkBeforeWrite({
      id: newRequestId(), method: 'GET', path: `/api/review/${segments[3]}`,
      query: '', device: request.device!, bodyBase64: '',
    });
    assertLegacyReview(current, id);
  }

  // Keep the separate Gmail feature check. A reviewed desk without it may
  // still write when it can prove the source is T3 or Notion.
  if (review && method !== 'GET' && !connection.capabilities.has('safe-gmail-send:v1')) {
    const inbox = await checkBeforeWrite({id:newRequestId(), method:'GET', path:'/api/inbox', query:'',
      device:request.device!, bodyBase64:''});
    let matches: {app?: string}[] = [];
    if (inbox.status === 200) {
      try {
        const data = decodeJson(Buffer.from(inbox.bodyBase64, 'base64')) as
          {items?: {threadId: string; app?: string}[]};
        if (Array.isArray(data?.items)) matches = data.items.filter((item) => item?.threadId === id);
      } catch { /* No trustworthy source proof. */ }
    }
    if (matches.length !== 1 || !['t3','notion'].includes(matches[0]?.app ?? '')) throw updateRequired();
  }

  let response: RelayResponse;
  try {
    response = await forward(request);
  } catch (error) {
    if (!mayWrite) throw error;
    if (error instanceof DeskOfflineError) throw offlineWrite();
    if (error instanceof HttpError) throw error;
    return c.json(unconfirmedRelayResult(path, template), error instanceof DeskTimeoutError ? 504 : 502);
  }
  const bytes = Buffer.from(response.bodyBase64, 'base64');
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (response.contentType) headers['content-type'] = response.contentType;
  if (response.status === 204 || response.status === 304) {
    return c.body(null, response.status as ContentfulStatusCode, headers);
  }
  return c.body(bytes as unknown as Uint8Array<ArrayBuffer>, response.status as ContentfulStatusCode, headers);
}

/**
 * The public cloud API. It shares route shapes with demo/live but keeps its
 * own middleware stack: wildcard CORS for phone WebViews, the device header,
 * per-IP/per-device rate limits, capped bodies and whisper-only voice.
 *
 * A valid X-Pinpoint-Token makes every normal API request a relay to the paired
 * desk. The desk sees its own API shape; the cloud is only a transport.
 */
export function createCloudApp(deps: CloudAppDeps): Hono<CloudVariables> {
  const { cloud } = deps;
  const log = deps.log ?? ((line: string) => console.info(line));
  const app = new Hono<CloudVariables>();
  const peers = nginxProxyPeers(cloud.env.mode === 'cloud' ? deps.nginxProxy : undefined);
  const makeTrafficLimits = () => ({
    ip: new FixedWindowRateLimiter(CLOUD_IP_REQUESTS_PER_MINUTE),
    device: new FixedWindowRateLimiter(CLOUD_DEVICE_REQUESTS_PER_MINUTE),
    live: new FixedWindowRateLimiter(CLOUD_THREAD_LIVE_PER_MINUTE),
    message: new FixedWindowRateLimiter(CLOUD_THREAD_MESSAGES_PER_MINUTE),
    voice: new FixedWindowRateLimiter(CLOUD_VOICE_REQUESTS_PER_MINUTE),
  });
  const sampleLimits = makeTrafficLimits();
  const pairedLimits = makeTrafficLimits();
  const pairedLiveIp = new FixedWindowRateLimiter(CLOUD_PAIRED_LIVE_IP_PER_MINUTE);
  const sampleLiveIp = new FixedWindowRateLimiter(CLOUD_SAMPLE_LIVE_IP_PER_MINUTE);
  const allSample = new FixedWindowRateLimiter(CLOUD_SAMPLE_TRAFFIC_PER_MINUTE);
  const failedSampleLimits = makeTrafficLimits();
  const failedAuth = new FixedWindowRateLimiter(CLOUD_FAILED_AUTH_PER_MINUTE);
  const preflightLimits = new FixedWindowRateLimiter(CLOUD_IP_REQUESTS_PER_MINUTE);
  const localLimits = new FixedWindowRateLimiter(CLOUD_IP_REQUESTS_PER_MINUTE);
  const charge = (limiter: FixedWindowRateLimiter, key: string) => {
    const decision = limiter.hit(key);
    if (!decision.allowed) throw tooMany(decision);
  };

  // One line per request. No bodies, transcripts, query strings or full IPs.
  app.use('*', async (c, next) => {
    const started = Date.now();
    const validDevice = normalizeDeviceId(c.req.header('x-pinpoint-device'));
    const template = matchApiPath(c.req.path)?.template ?? '/unknown';
    let thrown: unknown;
    try {
      await next();
    } catch (error) {
      thrown = error;
      throw error;
    } finally {
      const status = thrown
        ? thrown instanceof HttpError
          ? thrown.status
          : 500
        : c.res.status;
      const id = validDevice ? deviceHash(validDevice) : '-';
      log(`[cloud] ${c.req.method} ${template} ${status} ${Date.now() - started}ms device=${id}`);
    }
  });

  // CORS is deliberately public on the token-authenticated cloud (including
  // opaque phone WebViews). It is not authorization, and must run after routing.
  app.use('*', async (c, next) => {
    const method = c.req.method;
    const ip = socketIp(c, peers);
    c.set('clientIp', ip);
    const path = requestTarget(c);
    const route = path ? matchApiPath(path) : undefined;
    const preflight = method === 'OPTIONS';
    const requestedMethod = c.req.header('access-control-request-method');
    if (!route || (preflight ? !c.req.header('origin') || !requestedMethod ||
        !route.methods.includes(requestedMethod) : !route.methods.includes(method))) {
      charge(preflightLimits, ip);
      return c.notFound();
    }
    if (preflight) {
      charge(preflightLimits, ip);
      return next();
    }
    if (route.template === '/' || route.template === '/api/health') {
      // Keep the unauthenticated health probe separate from device budgets.
      const device = normalizeDeviceId(c.req.header(DEVICE_HEADER));
      const token = tokenHeader(c);
      const invalid = c.req.header(TOKEN_HEADER) !== undefined && !(device && token && cloud.desk.check(device, token));
      charge(invalid ? failedAuth : localLimits, ip);
      return next();
    }
    const device = normalizeDeviceId(c.req.header(DEVICE_HEADER));
    if (!device) {
      charge(failedAuth, ip);
      throw new HttpError(400, `A valid ${DEVICE_HEADER} header (UUID) is required`, 'bad_request');
    }
    c.set('deviceId', device);
    const token = tokenHeader(c);
    const presence = token ? cloud.desk.check(device, token) : null;
    if (route.template === '/api/pair' && method === 'DELETE' && !presence) {
      charge(failedAuth, ip);
      return c.json({ ok: true }); // revocation stays idempotent
    }
    const invalidToken = c.req.header(TOKEN_HEADER) !== undefined && !presence &&
      route.template !== '/api/pair';
    if (invalidToken) {
      // Older phones expect sample data after a token has been revoked or the
      // cloud restarts. Keep that fallback isolated even from normal sample
      // devices; only the failed-auth lane pays for it.
      charge(failedAuth, ip);
      const anonymous = createHash('sha256')
        .update(JSON.stringify([device, ip])).digest('hex');
      c.set('deviceId', `stale-${anonymous}`);
    }
    const limits = invalidToken ? failedSampleLimits :
      presence && route.template !== '/api/sample/reset' ? pairedLimits : sampleLimits;
    const live = route.template === '/api/thread/:threadId/live';
    charge(live && limits === pairedLimits ? pairedLiveIp :
      live && limits === sampleLimits ? sampleLiveIp : limits.ip, ip);
    if (limits !== pairedLimits && route.template !== '/api/pair') charge(allSample, 'sample');
    const bucket = c.get('deviceId');
    charge(limits.device, bucket);
    if (route.template === '/api/thread/:threadId/live') charge(limits.live, bucket);
    if (route.template === '/api/thread/:threadId/message') charge(limits.message, bucket);
    if (route.template === '/api/voice') charge(limits.voice, bucket);
    if (route.target === 'relay' && presence && token) {
      c.header('Access-Control-Allow-Origin', '*');
      try {
        return await relayToDesk(c, cloud.desk, presence, path!, route.template, token);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw relayError(error);
      }
    }
    return next();
  });
  app.use('*', cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', DEVICE_HEADER, TOKEN_HEADER, SAMPLE_HEADER, IDEMPOTENCY_HEADER],
    maxAge: 600,
  }));

  app.get('/', (c) => c.json({ name: 'pinpoint-cloud', ok: true, docs: '/api/health' }));

  app.get('/api/health', (c) => {
    const device = normalizeDeviceId(c.req.header(DEVICE_HEADER));
    const token = device ? tokenHeader(c) : null;
    const presence = device && token ? cloud.desk.check(device, token) : null;
    return c.json(
      cloud.health(
        presence ? { name: presence.name, online: presence.online } : undefined,
      ),
    );
  });

  /**
   * Pair with the desk that owns this code. Five attempts per device and per
   * IP per ten minutes; the token is shown once and stored hashed.
   */
  app.post('/api/pair', async (c) => {
    const raw = await readJsonBody(c.req.raw, 4 * 1024, 'Pairing body is too large');
    const code =
      raw && typeof raw === 'object' && 'code' in raw
        ? (raw as { code?: unknown }).code
        : undefined;
    const result = cloud.desk.pair({
      code: typeof code === 'string' ? code : null,
      deviceId: c.get('deviceId'),
      ip: c.get('clientIp'),
    });
    if (result.retryAfterSeconds !== undefined) {
      c.header('Retry-After', String(result.retryAfterSeconds));
    }
    const body: PairResult = { ok: result.ok };
    if (result.token) body.token = result.token;
    if (result.desk) body.desk = result.desk;
    if (result.error) body.error = result.error;
    return c.json(body, result.status as ContentfulStatusCode);
  });

  app.delete('/api/pair', (c) => {
    const token = tokenHeader(c);
    cloud.desk.unpair(c.get('deviceId'), token);
    return c.json({ ok: true });
  });

  app.get('/api/inbox', async (c) =>
    c.json(await workspaceFor(c, cloud).listInbox()),
  );

  app.get('/api/deck/:threadId', (c) =>
    c.json(workspaceFor(c, cloud).getDeck(c.req.param('threadId'))),
  );

  app.get('/api/review/:threadId', (c) =>
    c.json(workspaceFor(c, cloud).getDraft(c.req.param('threadId'))),
  );

  app.put('/api/review/:threadId', async (c) => {
    const raw = await readJsonBody(
      c.req.raw,
      MAX_CLOUD_JSON_BYTES,
      'JSON body exceeds 64 KB',
    );
    const parsed = draftInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(
        400,
        `Invalid review body${issue ? `: ${issue.path.join('.')} ${issue.message}` : ''}`,
        'bad_request',
      );
    }
    return c.json(workspaceFor(c, cloud).putDraft(c.req.param('threadId'), parsed.data));
  });

  async function reviewVersion(request: Request) {
    const raw = await readJsonBody(request, MAX_CLOUD_JSON_BYTES, 'JSON body exceeds 64 KB');
    const parsed = draftInputSchema.safeParse(raw);
    const revision = (raw as { revision?: unknown } | null)?.revision;
    if (!parsed.success || (revision !== undefined && (typeof revision !== 'string' || revision.length > 128))) {
      throw new HttpError(400, 'Invalid review body', 'bad_request');
    }
    return { sourceMessageId: parsed.data.sourceMessageId, sourceVersion: parsed.data.sourceVersion, revision };
  }

  app.post('/api/review/:threadId/preview', async (c) =>
    c.json(workspaceFor(c, cloud).preview(c.req.param('threadId'), await reviewVersion(c.req.raw))),
  );

  app.post('/api/edit/:threadId', async (c) => {
    const raw = await readJsonBody(
      c.req.raw,
      MAX_CLOUD_JSON_BYTES,
      'JSON body exceeds 64 KB',
    );
    const parsed = editInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(
        400,
        `Invalid edit body${issue ? `: ${issue.path.join('.')} ${issue.message}` : ''}`,
        'bad_request',
      );
    }
    return c.json(
      await workspaceFor(c, cloud).edit(
        c.req.param('threadId'),
        parsed.data.pointId,
        parsed.data.text,
        parsed.data,
      ),
    );
  });

  app.post('/api/ask/:threadId', async (c) => {
    const raw = await readJsonBody(
      c.req.raw,
      MAX_CLOUD_JSON_BYTES,
      'JSON body exceeds 64 KB',
    );
    const parsed = askInputSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(
        400,
        `Invalid question${issue ? `: ${issue.path.join('.')} ${issue.message}` : ''}`,
        'bad_request',
      );
    }
    const llm = cloud.askUsesModel(c.get('deviceId'));
    return c.json(
      await workspaceFor(c, cloud).ask(c.req.param('threadId'), parsed.data.question, { llm }),
    );
  });

  app.get('/api/thread/:threadId/live', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(workspaceFor(c, cloud).threadLive(c.req.param('threadId')));
  });

  app.post('/api/thread/:threadId/message', async (c) => {
    const threadId = c.req.param('threadId');
    const key = c.req.header(IDEMPOTENCY_HEADER);
    const parsed = threadMessageSchema.safeParse(await readJsonBody(c.req.raw, MAX_CLOUD_JSON_BYTES, 'JSON body exceeds 64 KB'));
    if (!parsed.success || !validRequestKey(key)) {
      return c.json({ ...messageFailure(threadId, 'failed', 'Invalid thread message.'), delivered: 'sample' }, 400);
    }
    const result = await workspaceFor(c, cloud).threadMessage(threadId, parsed.data, key);
    return c.json(result, messageStatus(result));
  });

  app.post('/api/task', async (c) => {
    writeRequestKey(c.req.raw.headers, false);
    const raw = await readJsonBody(
      c.req.raw,
      MAX_CLOUD_JSON_BYTES,
      'JSON body exceeds 64 KB',
    );
    const parsed = taskInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid task: text is required', 'bad_request');
    }
    const result = await workspaceFor(c, cloud).task(parsed.data.text);
    return c.json(result, result.ok ? 200 : 429);
  });

  app.post('/api/review/:threadId/send', async (c) => {
    const key = c.req.header(IDEMPOTENCY_HEADER);
    if (key !== undefined && !validRequestKey(key)) throw new HttpError(400, 'Invalid request key.', 'bad_request');
    return c.json(await workspaceFor(c, cloud).send(c.req.param('threadId'), await reviewVersion(c.req.raw), key));
  });

  app.post('/api/phone/:threadId/:pointId', (c) =>
    c.json(
      workspaceFor(c, cloud).phone(
        c.req.param('threadId'),
        c.req.param('pointId'),
      ),
    ),
  );

  app.post('/api/sample/reset', (c) => {
    workspaceFor(c, cloud).reset();
    return c.body(null, 204);
  });

  app.post('/api/voice', async (c) => {
    const device = c.get('deviceId');
    let bytes: Buffer;
    try {
      bytes = await readBodyCapped(
        c.req.raw,
        CLOUD_MAX_AUDIO_BYTES,
        'Audio exceeds 30 seconds',
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'Could not read audio body', 'bad_request');
    }
    if (bytes.length === 0) throw new HttpError(400, 'Empty audio body', 'bad_request');

    return c.json(
      await cloud.transcribe(device, bytes, {
        threadId: c.req.header('x-thread-id') || undefined,
        pointId: c.req.header('x-point-id') || undefined,
      }),
    );
  });

  app.notFound((c) => {
    c.header('Access-Control-Allow-Origin', '*');
    return c.json({ error: 'Not found', code: 'not_found' }, 404);
  });

  app.onError((error, c) => {
    c.header('Access-Control-Allow-Origin', '*');
    if (error instanceof HttpError) {
      for (const [name, value] of Object.entries(error.headers ?? {})) {
        c.header(name, value);
      }
      return c.json(
        { error: error.message, code: error.code },
        error.status as ContentfulStatusCode,
      );
    }
    console.error(`[cloud] unhandled error: ${errorMessage(error)}`);
    return c.json({ error: 'Internal server error', code: 'internal' }, 500);
  });

  return app;
}
