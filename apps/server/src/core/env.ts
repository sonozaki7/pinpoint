import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type SplitterProviderName = 'opencode' | 'anthropic' | 'fixture';

/** demo: local fixture showcase · live: this Mac's T3 Code · cloud: public sample workspace per device. */
export type PinpointMode = 'demo' | 'live' | 'cloud';

export interface Env {
  mode: PinpointMode;
  /** Bind address. Loopback by default; the cloud container overrides it. */
  host: string;
  port: number;
  /** Hex-encoded 32 random bytes; required for direct live HTTP access. */
  httpToken: string;
  /** Additional exact HTTP Host values (including port if used). */
  allowedHosts: string[];
  /** Optional trusted immediate proxy and its overwritten client-IP header. */
  trustedProxyPeer: string;
  t3Url: string;
  t3Token: string;
  /**
   * Privacy allowlist: T3 project ids or exact titles Pinpoint may read.
   * Live mode refuses to start when this is empty (see assertLivePrivacy).
   */
  t3Projects: string[];
  /**
   * Additional exact local API browser origins (comma-separated).
   */
  allowedOrigins: string[];
  splitterProvider: SplitterProviderName;
  splitterModel: string;
  /** DeepSeek API key (desk reviewer brain; cloud uses it only to phrase Ask answers). */
  deepseekKey: string;
  deepseekModel: string;
  /** Cloud ask cost guard: global LLM answers per UTC day (default 2,000). */
  askDailyCap: number;
  /** Voice hand-off: provider/model for `t3 thread start` (both or neither; default = the project's). */
  taskProvider: string;
  taskModel: string;
  /** Cloud sample: delay before a simulated hand-off task shows its result (PINPOINT_SAMPLE_TASK_MS). */
  sampleTaskMs: number;
  anthropicKey: string;
  anthropicModel: string;
  telegramToken: string;
  telegramChatId: string;
  /** Notion review source: integration token, review database and status property. */
  notionToken: string;
  notionReviewDb: string;
  notionStatusProp: string;
  notionNotesRoot: string;
  /** Legacy mail listing query; the draft review uses gmailDraftsQuery. */
  gmailQuery: string;
  /** GMAIL_DRAFTS_QUERY: which drafts are waiting for review (default label:pinpoint). */
  gmailDraftsQuery: string;
  whisperModel: string;
  /** whisper-cli threads (WHISPER_THREADS, default 4). */
  whisperThreads: number;
  /**
   * Demo recording helper: a JSON file of canned voice notes. When set, /api/voice
   * skips T3/whisper and returns the next note with a realistic delay.
   * Cloud honours it too, but only when it is explicitly set.
   */
  scriptedTranscripts: string;
  /** Cloud: delay before the sample agent's reply appears (PINPOINT_SAMPLE_REPLY_MS). */
  sampleReplyMs: number;
  /** apps/server */
  serverRoot: string;
  /** repo root (pinpoint/) */
  repoRoot: string;
  /** optional deck pin for a live recording (see loadDeckFixture) */
  deckFixture: string;
  /** apps/server/.data (or PINPOINT_DATA_DIR) */
  dataDir: string;
  /** demo/fixtures */
  fixturesDir: string;
  /** apps/server package.json version, reported by cloud /api/health. */
  serverVersion: string;
}

const SERVER_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/+$/, '');
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/+$/, '');

function readServerVersion(): string {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(SERVER_ROOT, 'package.json'), 'utf8'),
    ) as { version?: unknown };
    return typeof raw.version === 'string' && raw.version.length > 0 ? raw.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const SERVER_VERSION = readServerVersion();

function str(source: NodeJS.ProcessEnv, key: string, fallback = ''): string {
  const raw = source[key];
  if (raw === undefined) return fallback;
  // Accept the inline comments used in .env.example, e.g. "demo # demo | live".
  const value = raw.replace(/\s+#.*$/, '').trim();
  return value === '' ? fallback : value;
}

function provider(source: NodeJS.ProcessEnv): SplitterProviderName {
  const raw = str(source, 'SPLITTER_PROVIDER').toLowerCase();
  if (raw === 'opencode' || raw === 'anthropic' || raw === 'fixture') {
    return raw;
  }
  return 'opencode';
}

function list(source: NodeJS.ProcessEnv, key: string): string[] {
  return str(source, key)
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const rawMode = str(source, 'PINPOINT_MODE').toLowerCase();
  const mode: PinpointMode =
    rawMode === 'live' ? 'live' : rawMode === 'cloud' ? 'cloud' : 'demo';
  const cloud = mode === 'cloud';
  const live = mode === 'live';
  const demo = mode === 'demo';

  const port = Number.parseInt(str(source, 'PINPOINT_PORT', '8787'), 10);
  const defaultDataDir = path.join(SERVER_ROOT, '.data', demo ? 'demo' : '');
  const dataDir = path.resolve(str(source, 'PINPOINT_DATA_DIR', defaultDataDir));

  // Cloud deliberately never reads T3_*, TELEGRAM_* or splitter provider env:
  // the public server has no desk and never calls a model.
  const rawSampleReplyMs = Number.parseInt(str(source, 'PINPOINT_SAMPLE_REPLY_MS', '5000'), 10);
  const sampleReplyMs =
    Number.isFinite(rawSampleReplyMs) && rawSampleReplyMs >= 0 ? rawSampleReplyMs : 5_000;
  const rawThreads = Number.parseInt(str(source, 'WHISPER_THREADS', '4'), 10);
  const whisperThreads = Number.isFinite(rawThreads)
    ? Math.min(32, Math.max(1, rawThreads))
    : 4;
  const rawTaskMs = Number.parseInt(str(source, 'PINPOINT_SAMPLE_TASK_MS', '6000'), 10);
  const sampleTaskMs = Number.isFinite(rawTaskMs) && rawTaskMs >= 0 ? rawTaskMs : 6_000;
  const rawAskCap = Number.parseInt(str(source, 'PINPOINT_ASK_DAILY_CAP', '2000'), 10);
  const askDailyCap = Number.isFinite(rawAskCap) ? Math.max(0, rawAskCap) : 2_000;

  return {
    mode,
    host: str(source, 'PINPOINT_HOST', '127.0.0.1'),
    port: Number.isFinite(port) && port > 0 && port < 65536 ? port : 8787,
    httpToken: live ? str(source, 'PINPOINT_HTTP_TOKEN') : '',
    allowedHosts: list(source, 'PINPOINT_ALLOWED_HOSTS'),
    trustedProxyPeer: cloud ? str(source, 'PINPOINT_TRUSTED_PROXY_PEER') : '',
    t3Url: live ? str(source, 'T3_URL', 'http://127.0.0.1:3773').replace(/\/+$/, '') : '',
    t3Token: live ? str(source, 'T3_TOKEN') : '',
    t3Projects: live ? list(source, 'T3_PROJECTS') : [],
    allowedOrigins: cloud ? [] : list(source, 'PINPOINT_ALLOWED_ORIGINS'),
    splitterProvider: live ? provider(source) : 'fixture',
    splitterModel: live ? str(source, 'SPLITTER_MODEL', 'opencode-go/deepseek-v4.1-flash') : 'fixture',
    // The cloud server deliberately reads only this one model key, so Ask can
    // phrase an answer when the daily budget allows it. No other desk secret
    // is loaded in cloud mode.
    deepseekKey: demo ? '' : str(source, 'DEEPSEEK_API_KEY'),
    deepseekModel: str(source, 'DEEPSEEK_MODEL', 'deepseek-flash'),
    askDailyCap,
    taskProvider: live ? str(source, 'PINPOINT_TASK_PROVIDER') : '',
    taskModel: live ? str(source, 'PINPOINT_TASK_MODEL') : '',
    sampleTaskMs,
    anthropicKey: live ? str(source, 'ANTHROPIC_API_KEY') : '',
    anthropicModel: cloud ? '' : str(source, 'ANTHROPIC_MODEL', 'claude-sonnet-4-5'),
    telegramToken: live ? str(source, 'TELEGRAM_BOT_TOKEN') : '',
    telegramChatId: live ? str(source, 'TELEGRAM_CHAT_ID') : '',
    notionToken: live ? str(source, 'NOTION_TOKEN') : '',
    notionReviewDb: live ? str(source, 'NOTION_REVIEW_DB') : '',
    notionStatusProp: cloud ? 'Status' : str(source, 'NOTION_STATUS_PROP', 'Status'),
    notionNotesRoot: live ? str(source, 'NOTION_NOTES_ROOT') : '',
    gmailQuery: live ? str(source, 'GMAIL_QUERY') : '',
    gmailDraftsQuery: cloud ? 'label:pinpoint' : str(source, 'GMAIL_DRAFTS_QUERY', 'label:pinpoint'),
    whisperModel: str(source, 'WHISPER_MODEL'),
    whisperThreads,
    scriptedTranscripts: str(source, 'PINPOINT_SCRIPTED_TRANSCRIPTS'),
    sampleReplyMs,
    serverRoot: SERVER_ROOT,
    repoRoot: REPO_ROOT,
    deckFixture: mode !== 'live' ? '' : str(source, 'PINPOINT_DECK_FIXTURE'),
    dataDir,
    fixturesDir: path.join(REPO_ROOT, 'demo', 'fixtures'),
    serverVersion: SERVER_VERSION,
  };
}

/**
 * Privacy gate for live mode (SPEC §6 / live-run hardening).
 *
 * The owner's T3 Code holds private business threads. Pinpoint may only read
 * the projects named in T3_PROJECTS, so a live server started without that
 * allowlist must fail instead of listing everything.
 */
export function assertLivePrivacy(env: Env): void {
  if (env.mode !== 'live' || env.t3Projects.length > 0) return;
  throw new Error(
    'Refusing to start in live mode: T3_PROJECTS is empty. ' +
      'Set T3_PROJECTS to a comma-separated list of T3 project ids or exact project titles ' +
      '(for example T3_PROJECTS=pinpoint) so Pinpoint only reads the projects you allow.',
  );
}


export function isStrongHttpToken(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value) && new Set(value.toLowerCase()).size >= 12;
}

export function assertLocalHttp(env: Env): void {
  if (env.mode === 'cloud') return;
  if (env.httpToken && !isStrongHttpToken(env.httpToken)) {
    throw new Error('PINPOINT_HTTP_TOKEN must be 32 random bytes encoded as 64 hex characters.');
  }
  if (env.mode === 'live' && env.host !== '127.0.0.1' && !isStrongHttpToken(env.httpToken)) {
    throw new Error('A non-loopback live listener requires PINPOINT_HTTP_TOKEN.');
  }
}
