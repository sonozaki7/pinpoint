import fs from 'node:fs';
import path from 'node:path';

const MIN_SECRET = 8;
const MAX_CREDENTIAL_FILE = 64 * 1024;
const SECRET_KEY = /(?:token|secret|password|passwd|(?:api|private|auth|desk)[_-]?key|authorization|credential)$/i;
const KNOWN_CONFIG_KEYS = new Set(['anthropicKey', 'deepseekKey', 'httpToken']);
const CREDENTIAL_FILES = ['desk.json', 'google-client.json', 'google-token.json', 'telegram.json'];

const known = new Set<string>();
let exact: RegExp | undefined;
let dirty = false;
const fileVersions = new Map<string, string>();

function remember(value: unknown): void {
  if (typeof value !== 'string' || value.trim().length < MIN_SECRET || known.has(value)) return;
  known.add(value);
  dirty = true;
}

function collect(obj: unknown): void {
  if (obj === null || typeof obj !== 'object') return;
  for (const [key, value] of Object.entries(obj)) {
    if (SECRET_KEY.test(key) || KNOWN_CONFIG_KEYS.has(key)) remember(value);
    if (value && typeof value === 'object') collect(value);
  }
}

/** Collect only configured credentials. Stale exact values stay masked after a token refresh. */
export function configureDeskRedaction(env: object): () => void {
  collect(env);
  collect(process.env);
  const record = env as Record<string, unknown>;
  const dataDir = record.dataDir ?? record.PINPOINT_DATA_DIR;
  const refresh = () => {
    if (typeof dataDir !== 'string' || !dataDir) return;
    for (const name of CREDENTIAL_FILES) {
      const file = path.join(dataDir, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile() || stat.size > MAX_CREDENTIAL_FILE) continue;
        const version = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
        if (fileVersions.get(file) === version) continue;
        collect(JSON.parse(fs.readFileSync(file, 'utf8')));
        fileVersions.set(file, version);
      } catch { /* Not configured, or being atomically replaced; never log its contents. */ }
    }
  };
  refresh();
  return refresh;
}

const RULES: ReadonlyArray<readonly [RegExp, boolean]> = [
  [/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, false], // Telegram bot token
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, true],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, false],
  [/\bsk-(?:or-v1-)?[A-Za-z0-9_-]{16,}\b/g, false],
  [/([?&](?:wsTicket|ticket|token|key|api_key|access_token)=)[^&\s"']+/gi, true],
  [/\b((?:T3_TOKEN|TELEGRAM_BOT_TOKEN|ANTHROPIC_API_KEY|NOTION_TOKEN)\s*=\s*)[^\s"']+/g, true],
];

// Preserve UTF-16 width and line breaks in a reading copy, not its original characters.
const READING_MASK = '▧';
const PUBLIC_MASK = '[Pinpoint-hidden]';
const maskText = (value: string): string => value.replace(/[^\r\n\u2028\u2029]/g, READING_MASK);

function redact(value: string, preserveOffsets: boolean, replacement = '***'): string {
  if (dirty) {
    exact = new RegExp([...known].sort((a, b) => b.length - a.length)
      .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    dirty = false;
  }
  const mask = preserveOffsets ? maskText : () => replacement;
  let output = exact ? value.replace(exact, mask) : value;
  for (const [pattern, prefix] of RULES) {
    output = output.replace(pattern, (match, p: string) => {
      const value = prefix ? match.slice(p.length) : match;
      // The author may have typed a placeholder; don't invent a secret there.
      if (value === '***' || value === PUBLIC_MASK) return match;
      return prefix ? p + mask(value) : mask(value);
    });
  }
  return output;
}

export const redactSecrets = (value: string): string => redact(value, false);
export const redactSourceText = (value: string): string => redact(value, true);
export const redactDisplayText = (value: string): string => redact(value, false, PUBLIC_MASK);

export function hasPinpointMask(value: string | undefined): boolean {
  return Boolean(value && (value.includes(READING_MASK) || value.includes(PUBLIC_MASK) || /×{8,}/u.test(value)));
}

/** Real private text or a placeholder that Pinpoint may have displayed. */
export function containsPrivateText(value: string | undefined): boolean {
  return hasPinpointMask(value) || Boolean(value && redactSourceText(value) !== value);
}

/** Response/receipt fields are plain data. Use the offset-preserving path for reading copies. */
export function redactPublic<T>(value: T): T {
  if (typeof value === 'string') return redactDisplayText(value) as T;
  if (Array.isArray(value)) return value.map(redactPublic) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactPublic(item)])) as T;
  }
  return value;
}
