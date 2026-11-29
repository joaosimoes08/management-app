import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { encryptCredential } from '@simoes/snmp-core';
import { NetAppService } from './netapp.service';
import { OntapClient } from './ontap-client';
import { guardedOntapFetcher, isNetAppAddressBlocked, netappAllowedCidrs, resolveOntapHost } from './ontap-endpoint-guard';

const none = netappAllowedCidrs('');
const init = () => ({ method: 'GET' as const, headers: {}, signal: new AbortController().signal, redirect: 'manual' as const });
const blocked = /ONTAP_ENDPOINT_BLOCKED/;

describe('NetApp endpoint address policy', () => {
  it('blocks loopback, link-local/metadata, unspecified, private, CGNAT and IPv4-embedding IPv6 forms', () => {
    for (const address of ['127.0.0.1', '169.254.169.254', '0.0.0.0', '10.0.0.5', '172.16.0.1', '192.168.1.1', '100.64.0.1', '::1', '::', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '64:ff9b::7f00:1', '2002:7f00:1::', '::127.0.0.1', '::7f00:1', '::ffff:0:127.0.0.1', '::ffff:0:7f00:1', '::169.254.169.254', '::ffff:0:a9fe:a9fe', '100::1', '[::1]', '[::7f00:1]', 'not-an-ip']) {
      assert.equal(isNetAppAddressBlocked(address, none), true, address);
    }
  });

  it('allows public addresses', () => {
    for (const address of ['8.8.8.8', '2001:4860:4860::8888']) assert.equal(isNetAppAddressBlocked(address, none), false, address);
  });

  it('NETAPP_ALLOWED_CIDRS opens only the listed private ranges', () => {
    const allowed = netappAllowedCidrs('10.20.0.0/16,192.168.5.10/32');
    assert.equal(isNetAppAddressBlocked('10.20.1.1', allowed), false);
    assert.equal(isNetAppAddressBlocked('192.168.5.10', allowed), false);
    assert.equal(isNetAppAddressBlocked('10.30.0.1', allowed), true);
    assert.equal(isNetAppAddressBlocked('192.168.5.11', allowed), true);
  });

  it('never allows loopback or link-local, even when listed', () => {
    const allowed = netappAllowedCidrs('127.0.0.0/8,169.254.0.0/16,::1/128');
    for (const address of ['127.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', '::127.0.0.1', '::7f00:1', '::ffff:0:127.0.0.1', '::ffff:0:7f00:1', '::ffff:0:169.254.169.254']) assert.equal(isNetAppAddressBlocked(address, allowed), true, address);
  });
});

describe('resolveOntapHost', () => {
  it('rejects a host when any resolved address is blocked', async () => {
    await assert.rejects(() => resolveOntapHost('ontap.example', async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }], none), blocked);
    await assert.rejects(() => resolveOntapHost('localhost', async () => [{ address: '127.0.0.1', family: 4 }], none), blocked);
    await assert.rejects(() => resolveOntapHost('ontap.example', async () => [], none), blocked);
  });

  it('checks IP literals without DNS', async () => {
    let lookups = 0;
    await assert.rejects(() => resolveOntapHost('[::1]', async () => { lookups += 1; return []; }, none), blocked);
    await assert.rejects(() => resolveOntapHost('169.254.169.254', async () => { lookups += 1; return []; }, none), blocked);
    assert.equal(lookups, 0);
  });
});

/** Fake https.request: records the options and answers 200 with `body`, never touching the network. */
function fakeRequest(seen: any[], body = '{"records":[]}') {
  return ((url: URL, options: any, callback: (response: any) => void) => {
    const req: any = new EventEmitter();
    req.destroy = (error?: Error) => req.emit('error', error);
    req.end = () => {
      seen.push({ url, options });
      const response: any = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', Buffer.from(body));
      response.emit('end');
    };
    return req;
  }) as never;
}

describe('guardedOntapFetcher', () => {
  it('re-resolves on every request, so a rebinding answer is refused before any connection', async () => {
    const answers = ['8.8.4.4', '127.0.0.1'];
    const seen: any[] = [];
    const fetcher = guardedOntapFetcher({ resolver: async () => [{ address: answers.shift()!, family: 4 }], allowed: none, request: fakeRequest(seen) });
    const first = await fetcher(new URL('https://ontap.example/api/cluster'), init());
    assert.equal(first.status, 200);
    await assert.rejects(() => fetcher(new URL('https://ontap.example/api/cluster'), init()), blocked);
    assert.equal(seen.length, 1);
  });

  it('pins the connection to the checked address', async () => {
    const seen: any[] = [];
    const fetcher = guardedOntapFetcher({ resolver: async () => [{ address: '8.8.4.4', family: 4 }], allowed: none, request: fakeRequest(seen) });
    await fetcher(new URL('https://ontap.example/api/cluster'), init());
    const lookup = seen[0].options.lookup;
    const single = await new Promise<unknown[]>((resolve) => lookup('ontap.example', {}, (...args: unknown[]) => resolve(args)));
    assert.deepEqual(single, [null, '8.8.4.4', 4]);
    const all = await new Promise<unknown[]>((resolve) => lookup('ontap.example', { all: true }, (...args: unknown[]) => resolve(args)));
    assert.deepEqual(all, [null, [{ address: '8.8.4.4', family: 4 }]]);
  });

  it('opens a fresh connection per request, so a pooled socket never skips the DNS check', async () => {
    const seen: any[] = [];
    let resolves = 0;
    const fetcher = guardedOntapFetcher({ resolver: async () => { resolves += 1; return [{ address: '8.8.4.4', family: 4 }]; }, allowed: none, request: fakeRequest(seen) });
    await fetcher(new URL('https://ontap.example/api/cluster'), init());
    await fetcher(new URL('https://ontap.example/api/storage/volumes'), init());
    assert.equal(resolves, 2);
    for (const item of seen) assert.equal(item.options.agent, false);
  });

  it('refuses non-HTTPS URLs', async () => {
    const fetcher = guardedOntapFetcher({ resolver: async () => [{ address: '8.8.4.4', family: 4 }], allowed: none, request: fakeRequest([]) });
    await assert.rejects(() => fetcher(new URL('http://ontap.example/api/cluster'), init()), blocked);
  });

  it('is the OntapClient default, so blocked endpoints fail before connecting', async () => {
    for (const endpoint of ['https://127.0.0.1', 'https://169.254.169.254', 'https://[::1]', 'https://10.0.0.5']) {
      await assert.rejects(() => (new OntapClient(endpoint, 'reader', 'secret', 500) as any).getCollection('cluster?fields=name'), blocked, endpoint);
    }
  });
});

describe('NetAppService endpoint checks', () => {
  function service(resolve: (host: string) => Promise<unknown>) {
    const upserts: unknown[] = [];
    const svc = Object.create(NetAppService.prototype) as any;
    svc.prisma = { netAppIntegration: { upsert: async (args: unknown) => { upserts.push(args); return { id: 'i', siteId: 'site', endpointUrl: 'x', username: 'reader' }; } } };
    svc.access = { assertSite: async () => ({ id: 'site' }) };
    svc.audit = { record: async () => undefined };
    svc.keyring = () => ({ activeKeyId: 'active', keys: { active: new Uint8Array(32).fill(7) } });
    svc.resolveHost = resolve;
    return { svc, upserts };
  }
  const dto = (endpointUrl: string) => ({ endpointUrl, username: 'reader', password: 'pw' });
  const admin = { id: 'admin', roles: ['ADMIN'] };
  const rejects400 = (error: any) => error.getStatus() === 400 && error.getResponse().code === 'NETAPP_ENDPOINT_BLOCKED';

  it('configure rejects loopback and metadata literals without saving', async () => {
    for (const endpoint of ['https://127.0.0.1/', 'https://169.254.169.254/', 'https://[::1]/']) {
      const { svc, upserts } = service((host) => resolveOntapHost(host, async () => [], none));
      await assert.rejects(() => svc.configure('site', dto(endpoint), admin), rejects400, endpoint);
      assert.equal(upserts.length, 0);
    }
  });

  it('configure rejects a host name that resolves to an internal address', async () => {
    const { svc, upserts } = service((host) => resolveOntapHost(host, async () => [{ address: '169.254.169.254', family: 4 }], none));
    await assert.rejects(() => svc.configure('site', dto('https://metadata.attacker.example/'), admin), rejects400);
    assert.equal(upserts.length, 0);
  });

  it('configure saves a public endpoint', async () => {
    const { svc, upserts } = service((host) => resolveOntapHost(host, async () => [{ address: '8.8.4.4', family: 4 }], none));
    await svc.configure('site', dto('https://ontap.example/'), admin);
    assert.equal(upserts.length, 1);
  });

  it('refresh of a stored internal endpoint fails with ONTAP_ENDPOINT_BLOCKED and keeps the last snapshot', async () => {
    const keyring = { activeKeyId: 'active', keys: { active: new Uint8Array(32).fill(7) } };
    const record: any = { id: 'integration', siteId: 'site', endpointUrl: 'https://169.254.169.254', username: 'reader', ...encryptCredential({ password: 'pw' }, keyring), snapshot: { systems: [] } };
    let update: any;
    const svc = Object.create(NetAppService.prototype) as any;
    svc.prisma = { netAppIntegration: { findUnique: async () => record, update: async ({ data }: any) => { update = data; return { ...record, ...data }; } } };
    svc.access = { assertSite: async () => ({ id: 'site' }) };
    svc.audit = { record: async () => undefined };
    svc.keyring = () => keyring;
    await assert.rejects(() => svc.refresh('site', admin), (error: any) => error.getStatus() === 503 && error.getResponse().code === 'ONTAP_ENDPOINT_BLOCKED');
    assert.equal(update.lastErrorCode, 'ONTAP_ENDPOINT_BLOCKED');
    assert.equal(update.snapshot, undefined);
  });
});
