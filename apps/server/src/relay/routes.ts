/** The entire public relay surface. Paths are matched before Hono handlers run. */
const ROUTES = [
  ['/', ['GET'], 'cloud'],
  ['/api/health', ['GET', 'HEAD'], 'cloud'],
  ['/api/pair', ['POST', 'DELETE'], 'cloud'],
  ['/api/sample/reset', ['POST'], 'cloud'],
  ['/api/inbox', ['GET'], 'relay'],
  ['/api/deck/:threadId', ['GET'], 'relay'],
  ['/api/review/:threadId', ['GET', 'PUT'], 'relay'],
  ['/api/review/:threadId/preview', ['POST'], 'relay'],
  ['/api/review/:threadId/send', ['POST'], 'relay'],
  ['/api/edit/:threadId', ['POST'], 'relay'],
  ['/api/ask/:threadId', ['POST'], 'relay'],
  ['/api/task', ['POST'], 'relay'],
  ['/api/voice', ['POST'], 'relay'],
  ['/api/phone/:threadId/:pointId', ['POST'], 'relay'],
  ['/api/thread/:threadId/live', ['GET'], 'relay'],
  ['/api/thread/:threadId/message', ['POST'], 'relay'],
] as const;

function validSegment(input: string): boolean {
  if (!input || input.length > 600) return false;
  try {
    const decoded = decodeURIComponent(input);
    return decoded !== '.' && decoded !== '..' &&
      !/[/\\?#\u0000-\u0020\u007f]/u.test(decoded) &&
      !/%(?:25)*(?:2f|5c|3f|23|0[0-9a-f]|1[0-9a-f]|7f)/i.test(decoded);
  } catch {
    return false;
  }
}

export function matchApiPath(path: string) {
  if (path.length > 1_000) return undefined;
  const parts = path.split('/');
  for (const [template, methods, target] of ROUTES) {
    const pattern = template.split('/');
    if (parts.length === pattern.length && pattern.every((segment, n) =>
      segment.startsWith(':') ? validSegment(parts[n]!) : segment === parts[n]
    )) {
      const allowed: readonly string[] = methods;
      return { template, methods: allowed, target };
    }
  }
  return undefined;
}


/** Requests that can change state, even if the reply gets lost. */
export function relayMayWrite(method: string, template: string): boolean {
  return (method === 'POST' || method === 'PUT') &&
    (template.startsWith('/api/review/') || template.startsWith('/api/edit/') ||
      template.startsWith('/api/thread/') || template.startsWith('/api/phone/') ||
      template === '/api/task');
}

export function unconfirmedRelayResult(path: string, template: string) {
  const segment = path.split('/')[3];
  const threadId = segment ? decodeURIComponent(segment) : undefined;
  const app = template.startsWith('/api/thread/') || template === '/api/task' ? 'T3' :
    threadId?.startsWith('gmail:') ? 'Gmail' :
      threadId?.startsWith('notion:') ? 'Notion' : 'the app';
  return { ok: false, ...(threadId ? { threadId } : {}), code: 'send_unconfirmed',
    error: `Send unconfirmed. Check ${app}.` };
}
