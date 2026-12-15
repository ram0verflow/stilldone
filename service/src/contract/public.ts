// Checks against public web addresses that a person named in a work item or
// in chat, e.g. "https://shop.example.com/health answers within 300 ms".
//
// The address comes from people, so the server must never be turned into a
// way to reach its own network (SSRF). Only these go out:
// - https on port 443, with a real host name: no credentials, no IP literals;
// - to an address that DNS gives for that name and that is public: every
//   address the name resolves to is vetted, and the connection is pinned to
//   a vetted one, so a name can't re-resolve to 169.254.169.254 in between;
// - one request: redirects are reported, never followed;
// - a capped answer: 64 KB of body at most, within the check's timeout.
import { lookup as dnsLookup } from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const MAX_URL = 300;
const MAX_BODY_BYTES = 64 * 1024;
const PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/?-]*$/;
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Addresses that are not the public internet. Two lists: Node matches IPv4
 * addresses against IPv6 rules as ::ffff:a.b.c.d, so one list holding
 * ::ffff:0:0/96 would refuse every IPv4 address.
 */
const PRIVATE4 = new BlockList();
const PRIVATE6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE4.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) PRIVATE6.addSubnet(net, bits, 'ipv6');

export class RefusedAddress extends Error {}

/** Whether an IP address is on the public internet. */
export function isPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !PRIVATE4.check(ip, 'ipv4');
  if (family === 6) return !PRIVATE6.check(ip, 'ipv6');
  return false;
}

/**
 * The address in its one accepted form, or a reason it is refused. Static
 * rules only; where it points is checked when it is fetched.
 */
export function publicUrl(raw: string): { url: string } | { refused: string } {
  if (raw.length > MAX_URL) return { refused: 'the address is too long' };
  let u: URL;
  try { u = new URL(raw); } catch { return { refused: 'that is not a web address' }; }
  if (u.protocol !== 'https:') return { refused: 'only https addresses can be checked' };
  if (u.username || u.password) return { refused: 'addresses with a user name or password are not checked' };
  if (u.port && u.port !== '443') return { refused: 'only the standard https port (443) is checked' };
  const host = u.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, ''))) return { refused: 'use a host name, not an IP address' };
  if (!HOST.test(host) || /\.(local|localhost|internal|lan|home|corp|intranet|test|invalid|example)$/.test(host) || host === 'localhost') {
    return { refused: `${host} is not a public host name` };
  }
  const path = `${u.pathname}${u.search}`;
  if (!PATH.test(path)) return { refused: 'the path has characters that are not allowed' };
  return { url: `https://${host}${path}` };
}

/** Resolves a name and refuses it unless every address it has is public. */
export async function vetHost(host: string, resolve = dnsLookup): Promise<{ address: string; family: number }> {
  let all: { address: string; family: number }[];
  try { all = await resolve(host, { all: true, verbatim: true }); } catch (e) {
    throw new Error(`${host} has no address in DNS (${(e as NodeJS.ErrnoException).code ?? 'lookup failed'})`);
  }
  if (!all.length) throw new Error(`${host} has no address in DNS`);
  const bad = all.find((a) => !isPublicIp(a.address));
  if (bad) throw new RefusedAddress(`refused: ${host} points at a private address`);
  return all[0]!;
}

export interface PublicAnswer { status: number; body: string; ms: number; location?: string }

/** One GET to a public https address, pinned to a vetted IP. */
export async function fetchPublic(raw: string, timeoutMs: number, resolve = dnsLookup): Promise<PublicAnswer> {
  const ok = publicUrl(raw);
  if ('refused' in ok) throw new RefusedAddress(`refused: ${ok.refused}`);
  const u = new URL(ok.url);
  const t0 = performance.now();
  const pinned = await vetHost(u.hostname, resolve);
  // The socket connects to the vetted address only; TLS still checks the name.
  const lookup: LookupFunction = (_h, opts, cb) => {
    if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [pinned]);
    else cb(null, pinned.address, pinned.family);
  };
  return new Promise<PublicAnswer>((resolveP, reject) => {
    const req = https.request(u, {
      method: 'GET', lookup, agent: false, timeout: timeoutMs, servername: u.hostname,
      headers: { 'user-agent': 'StillDone-check/1 (+outcome checks for Jira)', accept: '*/*' },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => {
        res.destroy();
        const location = res.headers.location;
        resolveP({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString('utf8'),
          ms: Math.round(performance.now() - t0),
          ...(typeof location === 'string' ? { location: location.slice(0, 200) } : {}),
        });
      };
      res.on('data', (c: Buffer) => { chunks.push(c); size += c.length; if (size >= MAX_BODY_BYTES) finish(); });
      res.on('end', finish);
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    req.on('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}
