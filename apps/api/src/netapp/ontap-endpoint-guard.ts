import { lookup as dnsLookup, LookupAddress } from 'node:dns';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { allowedList, embeddedIpv4, isBlockedAddress } from '../application-links/link-probe';

/**
 * Never reachable from the ONTAP client, even when listed in NETAPP_ALLOWED_CIDRS:
 * unspecified, loopback, link-local (includes cloud metadata 169.254.169.254), multicast, reserved and discard-only
 * (100::/64) ranges. IPv4-compatible (::/96) and IPv4-translated (::ffff:0:0/96) forms are checked as their IPv4.
 */
const NEVER_ALLOWED = (() => {
  const list = new BlockList();
  for (const [address, prefix] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) list.addSubnet(address, prefix, 'ipv4');
  for (const [address, prefix] of [['::', 128], ['::1', 128], ['100::', 64], ['fe80::', 10], ['ff00::', 8]] as const) list.addSubnet(address, prefix, 'ipv6');
  return list;
})();

/**
 * Private and CGNAT ranges (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7, ...) are blocked unless the operator
 * allows them, e.g. `NETAPP_ALLOWED_CIDRS=10.20.0.0/16,192.168.5.10/32`. Empty by default.
 */
export const netappAllowedCidrs = (raw = process.env.NETAPP_ALLOWED_CIDRS ?? '') => allowedList(raw);

/** True when the ONTAP client must not connect to this address. IPv6 forms embedding an IPv4 are checked as that IPv4. */
export function isNetAppAddressBlocked(address: string, allowed: BlockList = netappAllowedCidrs()): boolean {
  const bare = address.replace(/^\[|\]$/g, '').split('%')[0];
  const value = embeddedIpv4(bare) ?? bare;
  const type = isIP(value);
  if (!type) return true;
  if (NEVER_ALLOWED.check(value, type === 4 ? 'ipv4' : 'ipv6')) return true;
  return isBlockedAddress(value, allowed);
}

export class OntapEndpointBlockedError extends Error {
  constructor() { super('ONTAP_ENDPOINT_BLOCKED'); }
}

export type OntapResolver = (hostname: string) => Promise<LookupAddress[]>;
export const systemResolver: OntapResolver = (hostname) => new Promise((resolve, reject) => dnsLookup(hostname, { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses)));

/** Resolves the ONTAP host and returns its addresses only when every one of them is allowed. */
export async function resolveOntapHost(hostname: string, resolver: OntapResolver = systemResolver, allowed: BlockList = netappAllowedCidrs()): Promise<LookupAddress[]> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(bare);
  if (literal) {
    if (isNetAppAddressBlocked(bare, allowed)) throw new OntapEndpointBlockedError();
    return [{ address: bare, family: literal }];
  }
  const addresses = await resolver(bare);
  if (!addresses.length || addresses.some((item) => isNetAppAddressBlocked(item.address, allowed))) throw new OntapEndpointBlockedError();
  return addresses;
}

export type OntapResponse = { status: number; ok: boolean; json(): Promise<unknown> };
export type OntapFetchInit = { method: 'GET'; headers: Record<string, string>; signal: AbortSignal; redirect: 'manual' };
export type OntapFetcher = (url: URL, init: OntapFetchInit) => Promise<OntapResponse>;
type RequestFn = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

function abortError() { const error = new Error('aborted'); error.name = 'AbortError'; return error; }
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * HTTPS GET for the ONTAP client. Every request opens its own connection (`agent: false`, no socket reuse), resolves the host, rejects any blocked answer and connects to the
 * address it checked (TLS still verifies the certificate against the host name), so DNS cannot change the target
 * between check and connect. Redirects are never followed: the caller sees the 3xx status.
 */
export function guardedOntapFetcher(options: { resolver?: OntapResolver; allowed?: BlockList; request?: RequestFn } = {}): OntapFetcher {
  const resolver = options.resolver ?? systemResolver;
  const send: RequestFn = options.request ?? (httpsRequest as unknown as RequestFn);
  return async (url, init) => {
    if (url.protocol !== 'https:') throw new OntapEndpointBlockedError();
    const allowed = options.allowed ?? netappAllowedCidrs();
    const [pinned] = await untilAborted(resolveOntapHost(url.hostname, resolver, allowed), init.signal);
    const lookup = (_hostname: string, lookupOptions: { all?: boolean }, callback: (...args: unknown[]) => void) => {
      if (lookupOptions?.all) callback(null, [pinned]); else callback(null, pinned.address, pinned.family);
    };
    return new Promise<OntapResponse>((resolve, reject) => {
      const req = send(url, { method: init.method, headers: init.headers, signal: init.signal, agent: false, lookup: lookup as never }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) { req.destroy(new Error('ONTAP_RESPONSE_TOO_LARGE')); return; }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status, ok: status >= 200 && status < 300, json: async () => JSON.parse(text) });
        });
        response.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  };
}
