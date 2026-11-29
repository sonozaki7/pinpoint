import { existsSync, readFileSync } from 'node:fs';
import { BlockList, isIP, SocketAddress } from 'node:net';
import { CLOUDFLARE_V4, CLOUDFLARE_V6 } from './cloudflareRanges.js';

/** SocketAddress canonicalizes alternate forms, including hex IPv4-mapped IPv6. */
function ip(value: string | undefined): string | undefined {
  if (!value || value.includes('%')) return undefined;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return undefined;
  const normalized = new SocketAddress({ address: value, family: 'ipv6' }).address;
  return normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
}

const edges = new BlockList();
for (const family of ['ipv4', 'ipv6'] as const) {
  const ranges = family === 'ipv4' ? CLOUDFLARE_V4 : CLOUDFLARE_V6;
  for (const range of ranges) {
    const [address, bits] = range.split('/');
    edges.addSubnet(address!, Number(bits), family);
  }
}

function ipBucket(address: string): string {
  if (isIP(address) === 4) return address;
  const [front, back] = address.split('::');
  const left = front ? front.split(':') : [];
  const right = back ? back.split(':') : [];
  const parts = back === undefined ? left :
    [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return parts.slice(0, 4).join(':') + '::/64';
}

/** Read only an unambiguous, up, directly connected IPv4 default gateway from Linux. */
export function dockerGateway(routeTable: string): string | undefined {
  const defaults = routeTable.trim().split('\n').slice(1).map((row) => row.trim().split(/\s+/))
    .filter(([, dest, , flags, , , , mask]) => dest === '00000000' && mask === '00000000' &&
      (parseInt(flags ?? '', 16) & 3) === 3);
  if (defaults.length !== 1) return undefined;
  const gateway = defaults[0]![2];
  if (!gateway || !/^[0-9a-f]{8}$/i.test(gateway) || gateway === '00000000') return undefined;
  return gateway.match(/../g)!.reverse().map((byte) => parseInt(byte, 16)).join('.');
}

/** Explicit modes only. Discovery is from kernel routes, never from a header or DNS. */
export function nginxProxyPeers(mode: string | undefined): ReadonlySet<string> {
  const peers = new Set<string>();
  if (mode !== 'loopback' && mode !== 'docker') return peers;
  peers.add('127.0.0.1');
  peers.add('::1');
  if (mode === 'docker' && process.platform === 'linux' && existsSync('/.dockerenv')) {
    try {
      const gateway = dockerGateway(readFileSync('/proc/net/route', 'utf8'));
      if (gateway) peers.add(gateway);
    } catch { /* No usable route: trust loopback only. */ }
  }
  return peers;
}

/** Headers must each contain one IP, never a list. All proxy values are ignored on other sockets. */
export function cloudClientIp(
  remote: string | undefined, proxyPeers: ReadonlySet<string>,
  nginxRealIp?: string, cloudflareIp?: string,
): string {
  const peer = ip(remote);
  if (!peer) return 'local';
  const edge = proxyPeers.has(peer) ? ip(nginxRealIp) : undefined;
  if (!edge) return ipBucket(peer);
  const cfVisitor = edges.check(edge, isIP(edge) === 4 ? 'ipv4' : 'ipv6')
    ? ip(cloudflareIp) : undefined;
  return ipBucket(cfVisitor ?? edge);
}
