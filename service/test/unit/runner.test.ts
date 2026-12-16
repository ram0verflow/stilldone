// Private-network runners: they connect out, get paired from the Jira panel,
// run only read-only HTTP and SQL checks against their own targets, and a
// runner that goes away makes its checks inconclusive, never failed.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { onRunner, type Pending } from '../../src/agent/agent.js';
import { evaluate } from '../../src/contract/evaluate.js';
import { runCheck } from '../../src/contract/runners.js';
import type { Check, Contract } from '../../src/contract/types.js';
import { allowed, Runner, type RunnerConfig } from '../../src/runner/cli.js';
import { forRunner, RunnerHub, RUNNER_LIMITS } from '../../src/runner/hub.js';
import { fakeApp, SHOP_FACTS, type FakeApp } from '../helpers.js';

let app: FakeApp;
before(async () => { app = await fakeApp(); });
after(() => app.close());

const health: Check = { id: 'http-health', title: 'App answers /health with 200', kind: 'http', target: 'runner:app', path: '/health', expectStatus: 200 };

/** The service's /runner routes, without the HTTP server around them. */
function fetchVia(hub: RunnerHub): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}'));
    const auth = (init?.headers as Record<string, string>)?.authorization;
    let status = 200; let json: unknown = {};
    if (path === '/runner/hello') json = hub.hello(body.name, body.facts);
    else if (path === '/runner/next') { const r = await hub.next(auth, body.facts); json = r; if (r.status === 'unknown') status = 401; }
    else if (path === '/runner/result') status = hub.result(auth, body.jobId, body.evidence) ? 200 : 404;
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const cfg = (): RunnerConfig => ({ service: 'https://stilldone.test', name: 'acme dc1', db: {}, app: { app: app.base } });

test('a runner gets a code and does nothing until a person enters it', async () => {
  let now = 1_000_000;
  const hub = new RunnerHub({ now: () => now });
  const r = hub.hello('acme dc1', SHOP_FACTS);
  assert.ok('code' in r);
  assert.match(r.code, /^[A-HJKMNP-Z2-9]{3}-[A-HJKMNP-Z2-9]{3}$/);
  assert.deepEqual(await hub.next(`Bearer ${r.token}`), { status: 'unpaired' });
  assert.deepEqual(await hub.next('Bearer nope'), { status: 'unknown' });
  assert.equal(await hub.run('site-1', health), undefined, 'an unpaired runner gets no checks');
  assert.equal(hub.approve('ZZZ-ZZZ', 'site-1').ok, false);
  assert.ok(hub.hasCode(r.code.toLowerCase()));
  assert.deepEqual(hub.approve(r.code, 'site-1'), { ok: true, name: 'acme dc1' });
  assert.equal(hub.approve(r.code, 'site-2').ok, false, 'a code works once');
  assert.equal(hub.status('site-1')?.name, 'acme dc1');
  assert.equal(hub.facts('site-1')?.via, 'runner');
  assert.equal(hub.facts('site-1')?.backups, false, 'runners never offer restore checks');
  assert.equal(hub.facts('site-2'), undefined);
  // Codes expire.
  const late = hub.hello('late', SHOP_FACTS);
  now += RUNNER_LIMITS.codeMs + 1;
  assert.ok('code' in late);
  assert.equal(hub.approve(late.code, 'site-3').ok, false);
});

test('a site that keeps entering wrong codes has to wait', () => {
  const hub = new RunnerHub();
  for (let i = 0; i < RUNNER_LIMITS.failedPairs; i++) hub.approve('AAA-AAA', 'site-1');
  const r = hub.hello('x', SHOP_FACTS);
  assert.ok('code' in r);
  assert.match((hub.approve(r.code, 'site-1') as { error: string }).error, /Too many/);
});

test('only HTTP and SQL checks aimed at the runner are sent to it', () => {
  assert.equal(forRunner({ ...health, target: 'app' }), undefined);
  assert.equal(forRunner({ id: 'x', title: 'x', kind: 'exec', target: 'runner:db', cmd: ['rm', '-rf', '/'] } as Check), undefined);
  assert.equal(forRunner({ id: 'u', title: 'u', kind: 'url', url: 'https://example.com/' } as Check), undefined);
  assert.equal((forRunner(health) as { target: string }).target, 'app');
  assert.equal(allowed({ id: 'x', title: 'x', kind: 'exec', target: 'db', cmd: ['true'] } as Check), false);
});

test('a check aimed at a runner with none connected cannot tell, rather than failing', async () => {
  const e = await runCheck(health, { httpBase: () => 'x', pgConfig: () => ({}), container: () => 'x' });
  assert.equal(e.inconclusive, true);
  assert.match(e.error ?? '', /no private runner/);
});

test('end to end: the runner checks the private app and the verdict follows it', async () => {
  const hub = new RunnerHub();
  const lines: string[] = [];
  const runner = new Runner(cfg(), fetchVia(hub), (l) => lines.push(l));
  const code = await runner.hello();
  hub.approve(code, 'site-1');
  const contract: Contract = { id: 'c1', siteId: 'site-1', issueKey: 'OPS-1', outcome: 'Internal app up', type: 'verified', checks: [health], intervalSec: 60, version: 1, createdAt: new Date().toISOString() };
  const targets = { httpBase: () => 'http://sandbox.invalid', pgConfig: () => ({}), container: () => 'x', remote: (c: Check) => hub.run('site-1', c) };

  app.status.set('/health', 200);
  const pending = evaluate(contract, targets);
  assert.equal(await runner.once(), 'job');
  const ok = await pending;
  assert.equal(ok.holds, true);
  assert.equal(ok.evidence[0]!.observed, 'HTTP 200');
  assert.ok(app.hits.includes('/health'), 'the private app was reached by the runner');

  app.status.set('/health', 503);
  const failing = evaluate(contract, targets);
  await runner.once();
  const bad = await failing;
  assert.equal(bad.holds, false);
  assert.equal(bad.inconclusive, undefined);
  assert.match(bad.evidence[0]!.observed, /503/);
  assert.match(lines.join('\n'), /FAILED/);

  // Another site's checks never reach this runner.
  assert.equal(await hub.run('site-2', health), undefined);
  // The person unpairs it: its checks can't tell any more.
  hub.unpairSite('site-1');
  const gone = await evaluate(contract, targets);
  assert.equal(gone.inconclusive, true);
  assert.equal(await runner.once(), 'unknown');
});

test('with a runner paired, drafts point database and app checks at it and drop commands', () => {
  const p: Pending = {
    issueKey: 'OPS-2', outcome: 'x', intervalSec: 60,
    probes: [
      { check: { ...health, target: 'app' }, why: 'The app must answer /health.' },
      { check: { id: 'rows', title: 'rows', kind: 'sql', target: 'db', query: 'select 1', expect: { op: 'gte', value: 1 } }, why: 'rows' },
      { check: { id: 'b', title: 'b', kind: 'exec', target: 'db', cmd: ['/sandbox/bin/verify-restore'] }, why: 'b' },
      { check: { id: 'j', title: 'j', kind: 'jira', probe: 'children-done', issueKey: 'OPS-2' }, why: 'j' },
    ],
  } as Pending;
  assert.equal(onRunner(p, SHOP_FACTS), p);
  const q = onRunner(p, { ...SHOP_FACTS, via: 'runner' });
  assert.deepEqual(q.probes.map((x) => (x.check as { target?: string }).target ?? x.check.kind), ['runner:app', 'runner:db', 'jira']);
  assert.match(q.probes[0]!.why, /private runner/);
});
