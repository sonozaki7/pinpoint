import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cloudClientIp, dockerGateway, nginxProxyPeers } from '../src/cloud/clientIp.js';
import { CLOUDFLARE_V4, CLOUDFLARE_V6 } from '../src/cloud/cloudflareRanges.js';
import { DeskHub, type DeskSocket } from '../src/cloud/deskHub.js';
import { loadSampleWorkspace } from '../src/cloud/sample.js';
import { CloudService } from '../src/cloud/service.js';
import { readEnv } from '../src/core/env.js';
import { createCloudApp } from '../src/http/cloudApp.js';
import { DESK_CAPABILITIES, type CloudToDesk } from '../src/relay/protocol.js';
import { stubVoice } from './helpers.js';

const loopback = '127.0.0.1';
const office = '192.0.2.10';
const visitor = '192.0.2.11';
const cfV4 = CLOUDFLARE_V4[11].split('/')[0];
const cfV6 = CLOUDFLARE_V6[1].split('/')[0];
const gateway = '172.24.0.1'; // synthetic bridge table below
const peers = new Set([loopback, '::1', gateway]);

describe('Cloudflare IP trust chain', () => {
  it('trusts strictly the default Docker bridge gateway, not adjacent containers', () => {
    const table = [
      'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT',
      'eth0 00000000 010018AC 0003 0 0 0 00000000 0 0 0',
      'eth0 000018AC 00000000 0001 0 0 0 0000FFFF 0 0 0',
    ];
    expect(dockerGateway(table.join('\n'))).toBe(gateway);
    expect(dockerGateway([...table, table[1]].join('\n'))).toBeUndefined();
    expect(dockerGateway(table.slice(0, 1).join('\n'))).toBeUndefined();
    expect(cloudClientIp(gateway, peers, cfV4, visitor)).toBe(visitor);
    expect(cloudClientIp('172.24.0.2', peers, cfV4, visitor)).toBe('172.24.0.2');
  });

  it('never trusts forwarded visitor headers when off, on direct connections, or without a verified Cloudflare edge', () => {
    expect(nginxProxyPeers(undefined).size).toBe(0);
    expect(nginxProxyPeers('1').size).toBe(0);
    expect(cloudClientIp(loopback, nginxProxyPeers(undefined), cfV4, visitor)).toBe(loopback);
    expect(cloudClientIp(office, peers, cfV4, visitor)).toBe(office);
    expect(cloudClientIp(loopback, peers, office, visitor)).toBe(office);
  });

  it('requires exactly one valid value for each recognized header', () => {
    for (const invalid of [undefined, 'not-an-address', `${office},${office}`, '192.0.2.10:443', 'fe80::1%eth0']) {
      expect(cloudClientIp(loopback, peers, invalid, visitor)).toBe(loopback);
      expect(cloudClientIp(loopback, peers, cfV4, invalid)).toBe(cfV4);
    }
  });

  it('normalizes mapped IPv4 and buckets IPv6 by /64 across valid Cloudflare ranges and their edges', () => {
    expect(cloudClientIp('::ffff:7f00:1', peers, '::ffff:' + cfV4, '0:0:0:0:0:FFFF:c000:20b')).toBe(visitor);
    expect(cloudClientIp('::1', peers, cfV6, '2001:0DB8:AAAA:2::2')).toBe('2001:db8:aaaa:2::/64');
    expect(cloudClientIp('::1', peers, cfV6, '2001:db8:aaaa:2:ffff:9:9:9')).toBe('2001:db8:aaaa:2::/64');
    expect(cloudClientIp('::1', peers, cfV6, '2001:db8:aaaa:3::2')).not.toBe('2001:db8:aaaa:2::/64');
    // Both ends of an official edge subnet qualify. Neighbours do not.
    for (const edge of ['104.16.0.0', '104.23.255.255', '2606:4700::', '2606:4700:ffff:ffff:ffff:ffff:ffff:ffff']) {
      expect(cloudClientIp(loopback, peers, edge, visitor)).toBe(visitor);
    }
    for (const edge of ['104.15.255.255', '2606:46ff:ffff::', '2606:4701::']) {
      expect(cloudClientIp(loopback, peers, edge, visitor)).not.toBe(visitor);
    }
  });
});

function harness(nginxProxy?: string) {
  const env = readEnv({ PINPOINT_MODE: 'cloud' });
  const desk = new DeskHub({ log: () => undefined });
  const cloud = new CloudService({ env, sample: loadSampleWorkspace(env), voice: stubVoice, desk });
  const logs: string[] = [];
  const app = createCloudApp({ cloud, nginxProxy, log: (line) => logs.push(line) });
  const request = (path: string, init: RequestInit, address = loopback) =>
    app.request(path, init, { incoming: { url: path, socket: { remoteAddress: address } } });
  return { cloud, desk, request, logs };
}

it('gives different Cloudflare visitors independent pairing limits and ignores a forged direct identity', async () => {
  const { cloud, request, logs } = harness('loopback');
  const pair = (ip: string, claimed: string, realViaProxy: string) => request('/api/pair', {
    method: 'POST',
    body: '{}',
    headers: { 'X-Pinpoint-Device': randomUUID(),
      'X-Real-IP': realViaProxy, 'CF-Connecting-IP': claimed, 'X-Forwarded-For': visitor },
  }, ip);
  try {
    for (let i = 0; i < 5; i++) expect((await pair(loopback, office, cfV4)).status).toBe(400);
    expect((await pair(loopback, office, cfV4)).status).toBe(429);
    expect((await pair(loopback, visitor, cfV4)).status).toBe(400);
    // nginx supplied the real direct visitor, not a Cloudflare edge.
    expect((await pair(loopback, visitor, office)).status).toBe(429);
    // An untrusted direct socket doesn't get to choose X-Real-IP either.
    expect((await pair(office, visitor, cfV4)).status).toBe(429);
    expect(logs.every((line) => !line.includes(office) && !line.includes(visitor))).toBe(true);
  } finally {
    cloud.stop();
  }
});

it('lets 12 paired glasses poll 30 times per minute behind one office address without weakening device limits', async () => {
  const { cloud, desk, request } = harness('loopback');
  let receive: ((message: string) => void) | undefined;
  let pairingCode: string | undefined;
  const socket: DeskSocket = {
    isOpen: () => true, close: () => undefined, onClose: () => undefined,
    onMessage: (handler) => { receive = handler; },
    send: (raw) => {
      const event = JSON.parse(raw) as CloudToDesk;
      if (event.type === 'pair-code') pairingCode = event.code;
      if (event.type === 'request') {
        receive?.(JSON.stringify({
          type: 'response', response: { id: event.request.id, status: 200, bodyBase64: 'e30=' },
        }));
      }
    },
  };
  desk.attach('fixture-desk', socket);
  receive?.(JSON.stringify({ type: 'hello', name: 'Fixture', capabilities: DESK_CAPABILITIES }));
  try {
    const credentials = Array.from({ length: 12 }, (_, index) => {
      receive?.(JSON.stringify({ type: 'request-pair-code', id: 'pair-' + index }));
      const deviceId = randomUUID();
      const paired = desk.pair({ code: pairingCode, deviceId, ip: 'setup-' + index });
      expect(paired.ok).toBe(true);
      return { deviceId, token: paired.token! };
    });
    const live = ({ deviceId, token }: typeof credentials[number]) => request('/api/thread/fixture/live', {
      headers: { 'X-Pinpoint-Device': deviceId, 'X-Pinpoint-Token': token,
        'X-Real-IP': cfV4, 'CF-Connecting-IP': office },
    });
    for (let poll = 0; poll < 30; poll++) {
      const results = await Promise.all(credentials.map(live));
      expect(results.every((result) => result.status === 200)).toBe(true);
    }
    for (let poll = 30; poll < 45; poll++) expect((await live(credentials[0]!)).status).toBe(200);
    expect((await live(credentials[0]!)).status).toBe(429);
  } finally {
    cloud.stop();
  }
});

it('lets 25 sample devices share one visitor bucket for 30 Live polls plus normal browsing', async () => {
  const { cloud, request } = harness('loopback');
  const devices = Array.from({ length: 25 }, () => randomUUID());
  const read = (route: string, deviceId: string) => request(route, {
    headers: { 'X-Pinpoint-Device': deviceId, 'x-pinpoint-sample':'developer',
      'X-Real-IP': cfV4, 'CF-Connecting-IP': office },
  });
  try {
    for (let i = 0; i < 30; i++) {
      expect((await Promise.all(devices.map((id) => read('/api/thread/login-fix/live', id))))
        .every((response) => response.status === 200)).toBe(true);
      if (i % 3 === 0) expect((await Promise.all(devices.map((id) => read('/api/inbox', id))))
        .every((response) => response.status === 200)).toBe(true);
    }
    for (let n = 30; n < 45; n++) expect((await read('/api/thread/login-fix/live', devices[0]!)).status).toBe(200);
    expect((await read('/api/thread/login-fix/live', devices[0]!)).status).toBe(429);
  } finally { cloud.stop(); }
});
