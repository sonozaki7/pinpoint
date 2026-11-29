import { timingSafeEqual } from 'node:crypto';
import { isStrongHttpToken, type Env } from '../core/env.js';

const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;
const LOOPBACK_ORIGIN = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;
const EVEN_ORIGIN = /^https:\/\/(?:[a-z0-9-]+\.)*evenrealities\.com$/i;

export function isAllowedLocalOrigin(origin: string, env: Env): boolean {
  return (env.mode === 'demo' && LOOPBACK_ORIGIN.test(origin)) ||
    EVEN_ORIGIN.test(origin) || env.allowedOrigins.includes(origin);
}

function matchesToken(received: string | null, configured: string): boolean {
  if (!isStrongHttpToken(configured)) return false;
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(received ?? '');
  return !!match && timingSafeEqual(Buffer.from(match[1]!), Buffer.from(configured));
}

/** Network-only guard. The desk relay goes to an app reference, never to this listener. */
export function protectLocalHttp(env: Env, answer: (request: Request) => Promise<Response> | Response) {
  const allowedHosts = new Set(env.allowedHosts.map((value) => value.toLowerCase()));
  if (env.host !== '0.0.0.0' && env.host !== '::') {
    const bare = env.host.includes(':') ? `[${env.host}]` : env.host;
    allowedHosts.add(`${bare.toLowerCase()}:${env.port}`);
  }
  return (request: Request): Promise<Response> | Response => {
    // Validate the actual header, not X-Forwarded-Host or a client-supplied URL.
    const host = request.headers.get('host')?.toLowerCase() ?? '';
    if (!LOOPBACK.test(host) && !allowedHosts.has(host)) {
      return Response.json({ error: 'Host not allowed', code: 'not_allowed' }, { status: 403 });
    }
    const origin = request.headers.get('origin');
    if (origin !== null && !isAllowedLocalOrigin(origin, env)) {
      return Response.json({ error: 'Origin not allowed', code: 'not_allowed' }, { status: 403 });
    }
    // Only actual CORS preflights can pass unauthenticated; Hono's CORS
    // handler returns 204 without running a route.
    const preflight = request.method === 'OPTIONS' && origin !== null &&
      request.headers.has('access-control-request-method');
    if (env.mode === 'live' && !preflight && !matchesToken(request.headers.get('authorization'), env.httpToken)) {
      return Response.json({ error: 'Direct desk access requires a token', code: 'unauthorized' }, {
        status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' },
      });
    }
    return answer(request);
  };
}
