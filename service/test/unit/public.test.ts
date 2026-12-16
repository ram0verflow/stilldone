// Checks on public web addresses: what may be reached (SSRF guards), how the
// answer is judged, and how addresses in a work item become checks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyEdit } from '../../src/agent/agent.js';
import { mentions } from '../../src/agent/drafter.js';
import { fetchPublic, isPublicIp, publicUrl, RefusedAddress, vetHost } from '../../src/contract/public.js';
import { runCheck, type TargetResolver } from '../../src/contract/runners.js';
import { SHOP_FACTS } from '../helpers.js';

test('only plain public https addresses are accepted', () => {
  assert.deepEqual(publicUrl('https://Shop.Example.com/health?probe=1'), { url: 'https://shop.example.com/health?probe=1' });
  assert.deepEqual(publicUrl('https://shop.example.com:443/'), { url: 'https://shop.example.com/' });
  const refused = [
    'http://shop.example.com/health', // not https
    'https://user:pw@shop.example.com/', // credentials
    'https://shop.example.com:8443/', // another port
    'https://169.254.169.254/latest/meta-data/', // IP literal (cloud metadata)
    'https://[::1]/', 'https://127.0.0.1/', 'https://2130706433/', // loopback, also as a number
    'https://localhost/', 'https://db.internal/', 'https://printer.local/', 'https://intranet/', // not public names
    'file:///etc/passwd', 'gopher://x.example.com/',
    `https://shop.example.com/${'a'.repeat(400)}`,
  ];
  for (const u of refused) assert.ok('refused' in publicUrl(u), u);
});

test('private, loopback, link-local and reserved addresses are not public', () => {
  for (const ip of ['10.1.2.3', '172.20.0.1', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', 'not-an-ip']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '16.4.107.130', '2606:4700:4700::1111']) assert.equal(isPublicIp(ip), true, ip);
});

test('a name with any private address is refused before anything connects (DNS rebinding)', async () => {
  const resolver = (addrs: string[]) => (async () => addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))) as never;
  assert.deepEqual(await vetHost('shop.example.com', resolver(['93.184.215.14'])), { address: '93.184.215.14', family: 4 });
  await assert.rejects(vetHost('shop.example.com', resolver(['93.184.215.14', '10.0.0.5'])), RefusedAddress);
  await assert.rejects(fetchPublic('https://evil.example.com/', 2000, resolver(['169.254.169.254'])), /private address/);
  await assert.rejects(fetchPublic('https://evil.example.com/', 2000, resolver(['::ffff:127.0.0.1'])), /private address/);
  await assert.rejects(fetchPublic('https://10.0.0.1/', 2000, resolver(['8.8.8.8'])), /IP address/);
});

const via = (answer: { status: number; body?: string; ms: number; location?: string }): TargetResolver => ({
  httpBase: () => { throw new Error('unused'); }, pgConfig: () => { throw new Error('unused'); }, container: () => { throw new Error('unused'); },
  fetchPublic: async () => ({ body: '', ...answer }),
});
const check = { id: 'u', title: 'shop answers', kind: 'url' as const, url: 'https://shop.example.com/health', expectStatus: 200, maxLatencyMs: 300 };

test('a public address holds when it answers 200 in time, and redirects are reported, not followed', async () => {
  const ok = await runCheck(check, via({ status: 200, ms: 120 }));
  assert.equal(ok.ok, true);
  assert.equal(ok.observed, 'HTTP 200, 120 ms');
  const slow = await runCheck(check, via({ status: 200, ms: 900 }));
  assert.equal(slow.ok, false);
  const moved = await runCheck(check, via({ status: 301, ms: 50, location: 'http://10.0.0.1/' }));
  assert.equal(moved.ok, false);
  assert.match(moved.observed, /HTTP 301, redirects to http:\/\/10\.0\.0\.1\/ \(not followed\)/);
  const down = await runCheck(check, { ...via({ status: 0, ms: 0 }), fetchPublic: async () => { throw new Error('connect ECONNREFUSED'); } });
  assert.equal(down.ok, false);
  assert.equal(down.inconclusive, undefined, 'the shop being down is the outcome breaking');
});

test('addresses in a work item become checks; the sandbox app is not also checked for them', () => {
  const m = mentions('Make sure https://shop.example.com/health answers within 300 ms. No orders are lost.', SHOP_FACTS);
  assert.deepEqual(m.wanted.map((p) => p.check.id), ['url-shop-example-com-health', 'rows-orders']);
  const u = m.wanted[0]!.check;
  assert.equal(u.kind, 'url');
  assert.equal(u.kind === 'url' && u.maxLatencyMs, 300);
  assert.equal(u.title, 'shop.example.com/health answers 200 within 300 ms');
  // "fast" without a number gets the usual 500 ms starting point.
  const fast = mentions('the storefront https://shop.example.com/ must stay fast', SHOP_FACTS).wanted[0]!.check;
  assert.equal(fast.kind === 'url' && fast.maxLatencyMs, 500);
  // Negated addresses are left out; private ones are refused with a reason.
  assert.deepEqual(mentions("don't check https://shop.example.com/health", SHOP_FACTS).wanted, []);
  const bad = mentions('check http://10.0.0.1/admin and https://169.254.169.254/latest', SHOP_FACTS);
  assert.deepEqual(bad.wanted, []);
  assert.equal(bad.refused?.length, 2);
});

test('a reply naming a private address says why it is not checked', () => {
  const p = { issueKey: 'K-1', outcome: 'x', intervalSec: 60, probes: [] };
  const r = applyEdit(p, 'also check https://localhost/admin', SHOP_FACTS);
  assert.match(r.note, /won't check https:\/\/localhost\/admin: localhost is not a public host name/);
  const added = applyEdit(p, 'also check https://shop.example.com/health', SHOP_FACTS);
  assert.match(added.note, /added "shop\.example\.com\/health answers 200"/);
});

test('each clause keeps its own time budget, and an address can ask for a status or text', () => {
  const m = mentions('The shop API health endpoint answers within 300 ms. The storefront https://shop.example.com/ answers within 1500 ms and shows "Winter sale".', SHOP_FACTS);
  const byId = Object.fromEntries(m.wanted.map((p) => [p.check.id, p.check]));
  const health = byId['http-health'];
  const shop = byId['url-shop-example-com'];
  assert.equal(health?.kind === 'http' && health.maxLatencyMs, 300);
  assert.equal(shop?.kind === 'url' && shop.maxLatencyMs, 1500);
  assert.equal(shop?.kind === 'url' && shop.bodyIncludes, 'Winter sale');
  const gone = mentions('https://shop.example.com/old answers 404', SHOP_FACTS).wanted[0]!.check;
  assert.equal(gone.kind === 'url' && gone.expectStatus, 404);
  // No budget in a clause means none, not the previous clause's.
  const plain = mentions('Keep /health within 300 ms. Also check https://shop.example.com/', SHOP_FACTS).wanted.find((p) => p.check.kind === 'url')!.check;
  assert.equal(plain.kind === 'url' && plain.maxLatencyMs, undefined);
});

test('a new time budget for a check already in the draft changes it in place', () => {
  const first = applyEdit({ issueKey: 'K-1', outcome: 'x', intervalSec: 60, probes: [] }, 'the health endpoint answers within 300 ms', SHOP_FACTS);
  assert.equal(first.pending.probes.length, 1);
  const r = applyEdit(first.pending, '/health within 500 ms', SHOP_FACTS);
  assert.equal(r.pending.probes.length, 1);
  const c = r.pending.probes[0]!.check;
  assert.equal(c.kind === 'http' && c.maxLatencyMs, 500);
  assert.match(r.note, /changed to "App answers \/health with 200 within 500 ms"/);
  // A bare mention doesn't drop the budget.
  const same = applyEdit(r.pending, 'also check /health', SHOP_FACTS);
  const c2 = same.pending.probes[0]!.check;
  assert.equal(c2.kind === 'http' && c2.maxLatencyMs, 500);
});

test('editing one part of an address check keeps the others, and a status changes only when named', () => {
  const start = applyEdit({ issueKey: 'K-1', outcome: 'x', intervalSec: 60, probes: [] }, 'https://shop.example.com/ answers within 1500 ms and shows "Winter sale"', SHOP_FACTS);
  const faster = applyEdit(start.pending, 'https://shop.example.com/ within 800 ms', SHOP_FACTS);
  const c = faster.pending.probes[0]!.check;
  assert.equal(c.kind === 'url' && c.maxLatencyMs, 800);
  assert.equal(c.kind === 'url' && c.bodyIncludes, 'Winter sale', 'the expected text is kept');
  assert.equal(c.kind === 'url' && c.expectStatus, 200);
  assert.match(c.title, /answers 200 within 800 ms and shows "Winter sale"/);
  const gone = applyEdit(faster.pending, 'https://shop.example.com/ answers 404', SHOP_FACTS);
  const g = gone.pending.probes[0]!.check;
  assert.equal(g.kind === 'url' && g.expectStatus, 404);
  assert.equal(g.kind === 'url' && g.maxLatencyMs, 800);
});
