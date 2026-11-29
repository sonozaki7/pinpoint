import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GMAIL_CHANGED, GMAIL_OPEN } from './connectors/gmail.js';
import { HttpError } from './core/errors.js';
import { DeepseekLlmConnector } from './connectors/deepseek.js';
import { attachDeskSocket } from './cloud/deskSocketServer.js';
import { CLOUD_MAX_DEVICES } from './cloud/limits.js';
import { loadSampleWorkspace } from './cloud/sample.js';
import { CloudService } from './cloud/service.js';
import { DeckStore } from './core/decks.js';
import { loadDemoData, loadDeckFixture } from './core/demo.js';
import { readEnv, assertLivePrivacy, assertLocalHttp, type Env } from './core/env.js';
import { FakeT3Client, FakeTelegramNotifier } from './core/fakes.js';
import { loadTelegramNotifier, loadT3Client, type TelegramHooks } from './core/loaders.js';
import { ReviewStore } from './core/reviews.js';
import { containsPrivateText, redactSecrets } from './core/redact.js';
import { PinpointService } from './core/service.js';
import { createSplitter } from './core/splitter/index.js';
import { gmailReviews } from './http/gmailReview.js';
import { createApp } from './http/app.js';
import { reviewWritesReady, sendResultStatus } from './http/reviewSafety.js';
import { protectLocalHttp } from './http/localAccess.js';
import { createCloudApp } from './http/cloudApp.js';
import { createSources } from './sources/index.js';
import { GmailDraftSource, withGmailReview } from './sources/gmail.js';
import { createVoiceService } from './voice/service.js';
import type { AttentionThread } from './core/types.js';
import { validRequestKey } from './core/thread-message.js';

export interface LocalRuntime {
  /** In-process relay only. Serve protectLocalHttp(), never app.fetch directly. */
  app: ReturnType<typeof createApp>;
  service: PinpointService;
  server: ReturnType<typeof serve>;
  close: () => Promise<void>;
}

async function runCloud(env: Env): Promise<void> {
  // Cloud never loads T3, Telegram or a splitter. The sample workspace comes
  // straight from demo fixtures, so a device opens its deck instantly.
  const sample = loadSampleWorkspace(env);
  const voice = createVoiceService(env);
  // The one model key the cloud holds: it only phrases Ask answers, within the
  // per-device and daily caps. No key, or a spent cap, means exact sentences.
  const llm = env.deepseekKey
    ? new DeepseekLlmConnector({ apiKey: env.deepseekKey, model: env.deepseekModel })
    : undefined;
  const cloud = new CloudService({ env, sample, voice, ...(llm ? { llm } : {}) });
  const app = createCloudApp({ cloud, nginxProxy: process.env.PINPOINT_NGINX_PROXY });
  const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host });
  // Desk WebSockets share the HTTP server; nginx/Cloudflare pass the upgrade.
  const detachDeskSocket = attachDeskSocket(server as unknown as Server, cloud.desk, { nginxProxy: process.env.PINPOINT_NGINX_PROXY });

  console.info(
    `[pinpoint] listening on http://${env.host}:${env.port} mode=cloud version=${env.serverVersion} ` +
      `workspace=sample devices<=${CLOUD_MAX_DEVICES} state=memory (restart wipes it) splitter=fixture ` +
      `ask=${llm ? `${llm.name} cap ${env.askDailyCap}/day` : 'retrieval only'} ` +
      `voice=whisper pairing=desk`,
  );

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    console.info(`[pinpoint] shutting down (${signal})`);
    const force = setTimeout(() => process.exit(0), 4_000);
    force.unref();
    cloud.stop();
    detachDeskSocket();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/**
 * Start the normal demo/live server and return it without installing signal
 * handlers. `npm run desk` uses the same app in-process to answer relayed
 * requests; the standalone entry below keeps the old CLI behaviour.
 */
export async function startLocal(env: Env): Promise<LocalRuntime> {
  assertLivePrivacy(env);
  assertLocalHttp(env);
  const demo = env.mode === 'demo' ? loadDemoData(env.fixturesDir) : undefined;
  const deckFixture = env.mode === 'live' && env.deckFixture ? loadDeckFixture(env.deckFixture) : undefined;
  if (deckFixture) console.info('[pinpoint] loaded a local deck fixture');

  let t3;
  let t3Live = false;
  if (demo) {
    t3 = new FakeT3Client(demo.fixtures);
  } else {
    const loaded = await loadT3Client(env);
    t3 = loaded.client;
    t3Live = loaded.live;
    if (!loaded.live) {
      console.warn(
        `[pinpoint] T3 client unavailable (${redactSecrets(loaded.reason ?? 'unknown reason')}); waiting in live mode with no threads`,
      );
    }
  }

  let service: PinpointService | null = null;
  // The loader passes this whole object to the notifier at runtime.
  function protectedPhoneOptions(requestKey?: string, sourceVersion?: string) {
    if (!reviewWritesReady()) throw new HttpError(409, 'Update Pinpoint on your computer', 'desk_update_required');
    if (!validRequestKey(requestKey) || !sourceVersion) throw new HttpError(409, 'Update Pinpoint on your glasses', 'client_update_required');
    return {requestKey, sourceVersion};
  }
  const telegramHooks: TelegramHooks & {
    protectedReviewCallbacks: true;
    onAnswer(threadId: string, pointId: string, option: string, requestKey?: string, sourceVersion?: string): Promise<void>;
    onApprove(threadId: string, requestKey?: string, sourceVersion?: string): Promise<void>;
    onSend(threadId: string, sourceMessageId?: string, sourceVersion?: string, requestKey?: string, revision?: string): Promise<void>;
    onCheckMail(threadId: string, sourceMessageId: string, sourceVersion: string): Promise<{revision:string; recipient:string; subject:string; body:string}>;
  } = {
    protectedReviewCallbacks: true,
    onAgreeAll: async (threadOrId: AttentionThread | string, requestKey?: string, sourceVersion?: string) => {
      if (!service) throw new Error('Server is still starting');
      const thread =
        typeof threadOrId === 'string'
          ? await service.inbox.lookupThread(threadOrId)
          : threadOrId;
      if (!thread) throw new Error(`Unknown thread ${threadOrId}`);
      await service.agreeAll(thread, protectedPhoneOptions(requestKey, sourceVersion));
    },
    onAnswer: async (threadId, pointId, option, requestKey?: string, sourceVersion?: string) => {
      if (!service) throw new Error('Server is still starting');
      await service.answer(threadId, pointId, option, protectedPhoneOptions(requestKey, sourceVersion));
    },
    onApprove: async (threadId, requestKey?: string, sourceVersion?: string) => {
      if (!service) throw new Error('Server is still starting');
      await service.approve(threadId, protectedPhoneOptions(requestKey, sourceVersion));
    },
    onCheckMail: async (threadId, sourceMessageId, sourceVersion) => {
      if (!service) throw new Error('Server is still starting');
      if (!threadId.startsWith('gmail:')) throw new HttpError(409, GMAIL_CHANGED, 'changed');
      await service.inbox.lookupThread(threadId);
      const source = service.inbox.sourceFor(threadId);
      if (!(source instanceof GmailDraftSource)) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
      await source.checkVersionForSend(threadId, sourceMessageId, env.dataDir, sourceVersion);
      const {source: current} = await source.getSource(threadId);
      const review = await service.getDraft(threadId);
      if (current.sourceMessageId !== sourceMessageId || review.sourceVersion !== sourceVersion ||
          review.notes.length || !review.revision) throw new HttpError(409, GMAIL_CHANGED, 'changed');
      const recipient = current.target?.recipient;
      const subject = current.target?.subject ?? '';
      if (!recipient || containsPrivateText(subject)) throw new HttpError(409, GMAIL_OPEN, 'gmail_format');
      return {revision:review.revision, recipient, subject, body:current.text};
    },
    onSend: async (threadId: string, sourceMessageId?: string, sourceVersion?: string, requestKey?: string, revision?: string) => {
      if (!service) throw new Error('Server is still starting');
      if (!threadId.startsWith('gmail:') || !sourceMessageId || !sourceVersion || !revision ||
          !validRequestKey(requestKey)) throw new HttpError(409, GMAIL_CHANGED, 'changed');
      const active = service;
      await gmailReviews(active).lock(threadId, async () => {
        const result = await withGmailReview({sourceVersion,revision}, env.dataDir,
          () => active.send(threadId, {via:'telegram',sourceVersion,revision,requestKey}),
          {asWritten:true,currentRevision:draft=>draft.revision});
        if (!result.ok) throw new HttpError(sendResultStatus(result), result.error ?? 'Open this draft in Gmail.', result.code);
      });
    },
  };
  const telegramLoaded = demo
    ? { live: false, notifier: new FakeTelegramNotifier(), reason: undefined }
    : await loadTelegramNotifier(env, telegramHooks);
  if (!telegramLoaded.live && telegramLoaded.reason) {
    console.warn(`[pinpoint] Telegram notifier unavailable: ${redactSecrets(telegramLoaded.reason)}`);
  }

  const decks = new DeckStore(env.dataDir);
  const reviews = new ReviewStore(env.dataDir);
  const voice = createVoiceService(env);
  const { sources, connectors } = createSources(env, t3, { demo: env.mode === 'demo' });
  // One reviewer model for sorting, evidence, Ask and the edit fallback:
  // DeepSeek when its key is set, otherwise the opencode CLI. Demo uses none.
  const llm = connectors.llm;
  const splitter = createSplitter(env, llm ? { llm } : {});
  console.info(
    `[pinpoint] review sources: ${sources.map((source) => source.app).join(', ')}; model=${llm?.name ?? 'none'}`,
  );

  service = new PinpointService({
    env,
    t3,
    t3Live,
    telegram: telegramLoaded.notifier,
    splitter,
    decks,
    reviews,
    voice,
    precomputed: demo?.precomputed ?? deckFixture,
    sources,
    ...(llm ? { llm } : {}),
    ...(connectors.notes ? { notes: connectors.notes } : {}),
  });

  await service.start();
  const app = createApp({ service });
  // The outbound relay gets app.fetch directly. No header selects that path.
  const server = serve({
    fetch: protectLocalHttp(env, app.fetch),
    port: env.port,
    hostname: env.host,
  });

  console.info(
    `[pinpoint] listening on http://${env.host}:${env.port} mode=${env.mode} splitter=${splitter.label} telegram=${telegramLoaded.notifier.mode}`,
  );

  void service.preload();

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await service.stop();
    } catch (error) {
      console.warn(`[pinpoint] shutdown error: ${redactSecrets((error as Error).message)}`);
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return { app, service, server, close };
}

async function main(): Promise<void> {
  const env = readEnv();
  // Privacy gate: a live server without an allowlist must not start (SPEC §6).
  assertLivePrivacy(env);
  if (env.mode === 'cloud') {
    await runCloud(env);
    return;
  }

  const runtime = await startLocal(env);
  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.info(`[pinpoint] shutting down (${signal})`);
    const force = setTimeout(() => process.exit(0), 4_000);
    force.unref();
    await runtime.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
})();

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`[pinpoint] failed to start: ${redactSecrets((error as Error).message)}`);
    process.exit(1);
  });
}
