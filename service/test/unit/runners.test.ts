import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { runCheck, targetUrl, TargetUnavailable, type TargetResolver } from '../../src/contract/runners.js';
import { evaluate } from '../../src/contract/evaluate.js';
import type { Contract } from '../../src/contract/types.js';

let server: http.Server;
let base = '';
let healthy = true;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(healthy ? 200 : 503).end(healthy ? 'status: ok' : 'down');
    } else if (req.url === '/slow') {
      setTimeout(() => res.writeHead(200).end('late'), 150);
    } else if (req.url === '/huge') {
      // An endless body: a check must stop reading, not buffer it all.
      res.writeHead(200);
      const chunk = Buffer.alloc(64 * 1024, 120);
      const pump = () => { while (res.write(chunk)) { /* fill */ } };
      res.on('drain', pump);
      pump();
      req.on('close', () => res.destroy());
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: '/health' }).end();
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const targets = (): TargetResolver => ({
  httpBase: () => base,
  pgConfig: () => ({ host: '127.0.0.1', port: 1 }),
  container: (t) => `missing-${t}`,
});

test('http check passes on expected status and body', async () => {
  healthy = true;
  const e = await runCheck({ id: 'h', title: 'up', kind: 'http', target: 'app', path: '/health', bodyIncludes: 'ok' }, targets());
  assert.equal(e.ok, true, e.observed);
  assert.equal(e.observed, 'HTTP 200, body has "ok"');
});

test('http check fails with evidence when the service is down', async () => {
  healthy = false;
  const e = await runCheck({ id: 'h', title: 'up', kind: 'http', target: 'app', path: '/health', bodyIncludes: 'ok' }, targets());
  healthy = true;
  assert.equal(e.ok, false);
  assert.match(e.observed, /HTTP 503/);
  assert.match(e.observed, /lacks "ok"/);
});

test('http check does not follow redirects, so a redirect is not a pass', async () => {
  const e = await runCheck({ id: 'r', title: 'r', kind: 'http', target: 'app', path: '/redirect' }, targets());
  assert.equal(e.ok, false);
  assert.match(e.observed, /HTTP 302/);
});

test('http latency budget is enforced', async () => {
  const e = await runCheck({ id: 's', title: 's', kind: 'http', target: 'app', path: '/slow', maxLatencyMs: 50 }, targets());
  assert.equal(e.ok, false);
  assert.match(e.observed, /ms$/);
});

test('an unreachable target is a failure with an error, never a crash', async () => {
  const t: TargetResolver = { ...targets(), httpBase: () => 'http://127.0.0.1:1' };
  const e = await runCheck({ id: 'x', title: 'x', kind: 'http', target: 'app', path: '/', timeoutMs: 1000 }, t);
  assert.equal(e.ok, false);
  assert.equal(e.observed, 'no answer');
  assert.ok(e.error);
});

test('sql check against a closed port fails cleanly', async () => {
  const e = await runCheck({ id: 'q', title: 'q', kind: 'sql', target: 'db', query: 'select 1', expect: { op: 'eq', value: 1 }, timeoutMs: 1000 }, targets());
  assert.equal(e.ok, false);
  assert.equal(e.expected, '= 1');
});

test('attestation expires', async () => {
  const now = new Date('2026-12-14T00:00:00Z');
  const fresh = await runCheck({ id: 'a', title: 'a', kind: 'attestation', validForDays: 30, signedBy: 'Dana', signedAt: '2026-12-01T00:00:00Z' }, targets(), now);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.observed, 'signed by Dana 13 days ago');
  const stale = await runCheck({ id: 'a', title: 'a', kind: 'attestation', validForDays: 7, signedBy: 'Dana', signedAt: '2026-12-01T00:00:00Z' }, targets(), now);
  assert.equal(stale.ok, false);
  const unsigned = await runCheck({ id: 'a', title: 'a', kind: 'attestation', validForDays: 7 }, targets(), now);
  assert.equal(unsigned.observed, 'not signed');
});

test('a contract with no checks never holds', async () => {
  const c: Contract = { id: 'c', siteId: 's', issueKey: 'K-1', outcome: 'o', type: 'verified', checks: [], intervalSec: 60, version: 1, createdAt: '' };
  const v = await evaluate(c, targets());
  assert.equal(v.holds, false);
});

test('checks never leave their target (audit C3: SSRF)', async () => {
  for (const path of ['//169.254.169.254/latest/meta-data/iam', 'http://example.com/', '/\\evil', 'health', '/a b', '/%2F%2Fevil']) {
    const e = await runCheck({ id: 'x', title: 'x', kind: 'http', target: 'app', path, timeoutMs: 1000 }, targets());
    assert.equal(e.ok, false, path);
    assert.match(e.error ?? '', /refused path/, path);
  }
  assert.equal(targetUrl('http://10.0.0.5:8080', '/orders/count'), 'http://10.0.0.5:8080/orders/count');
});

test('an endless response body is cut off, not buffered', async () => {
  const t0 = Date.now();
  const e = await runCheck({ id: 'b', title: 'b', kind: 'http', target: 'app', path: '/huge', bodyIncludes: 'never', timeoutMs: 5000 }, targets());
  assert.equal(e.ok, false);
  assert.match(e.observed, /HTTP 200/);
  assert.ok(Date.now() - t0 < 2000, 'returns as soon as the cap is reached');
});

test('a missing sandbox makes a check inconclusive, not failed', async () => {
  const gone: TargetResolver = { ...targets(), httpBase: () => { throw new TargetUnavailable('this site has no sandbox'); } };
  const e = await runCheck({ id: 'h', title: 'h', kind: 'http', target: 'app', path: '/health' }, gone);
  assert.equal(e.inconclusive, true);
  assert.equal(e.observed, 'could not check');
  const stopped: TargetResolver = { ...targets(), httpBase: () => { throw new Error('app is stopped'); } };
  const s = await runCheck({ id: 'h', title: 'h', kind: 'http', target: 'app', path: '/health' }, stopped);
  assert.equal(s.inconclusive, undefined, 'a stopped app is a real failure');
  assert.match(s.error ?? '', /app is stopped/);
});
