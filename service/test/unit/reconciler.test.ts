import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ContractStore } from '../../src/contract/store.js';
import { Reconciler, type ReconcileEvent } from '../../src/contract/reconciler.js';
import type { Contract } from '../../src/contract/types.js';

let server: http.Server;
let base = '';
let answers: number[] = [];
let fallback = 200;

before(async () => {
  server = http.createServer((_req, res) => {
    const code = answers.length ? answers.shift()! : fallback;
    res.writeHead(code).end('x');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

function contract(id = 'c1'): Contract {
  return {
    id, siteId: 'site-a', issueKey: 'OPS-1', outcome: 'API answers', type: 'verified',
    checks: [{ id: 'up', title: 'API answers 200', kind: 'http', target: 'app', path: '/' }],
    intervalSec: 60, version: 1, createdAt: '2026-12-14T00:00:00Z',
  };
}

function setup(clockStart = Date.parse('2026-12-14T10:00:00Z')) {
  let now = clockStart;
  const store = new ContractStore();
  const events: ReconcileEvent[] = [];
  const r = new Reconciler({
    store,
    targetsFor: () => ({ httpBase: () => base, pgConfig: () => ({}), container: () => '' }),
    onEvent: (e) => { events.push(e); },
    confirmDelayMs: 1,
    clock: () => new Date(now),
    sleep: async () => {},
  });
  return { store, events, r, advance: (sec: number) => { now += sec * 1000; } };
}

test('first passing check reports verified, later passes stay quiet', async () => {
  fallback = 200; answers = [];
  const { store, events, r } = setup();
  store.save(contract());
  await r.check(contract());
  await r.check(contract());
  assert.deepEqual(events.map((e) => e.type), ['verified']);
  assert.equal(store.status('c1')?.state, 'holding');
});

test('a single blip is confirmed away and does not reopen anything', async () => {
  fallback = 200; answers = [503];
  const { store, events, r } = setup();
  store.save(contract());
  await r.check(contract());
  assert.deepEqual(events.map((e) => e.type), ['verified']);
  assert.equal(store.history('c1').length, 1);
});

test('a confirmed failure breaks, repeats as still_broken, and restores with duration', async () => {
  fallback = 200; answers = [];
  const { store, events, r, advance } = setup();
  store.save(contract());
  await r.check(contract());
  fallback = 503;
  advance(60);
  const s = await r.check(contract());
  assert.equal(s.state, 'broken');
  assert.deepEqual(s.failing, ['up']);
  r.markRepairing('c1');
  assert.equal(store.status('c1')?.state, 'repairing');
  advance(60);
  await r.check(contract());
  fallback = 200;
  advance(120);
  await r.check(contract());
  assert.deepEqual(events.map((e) => e.type), ['verified', 'broke', 'still_broken', 'restored']);
  const restored = events.at(-1);
  assert.ok(restored && restored.type === 'restored');
  assert.equal(restored.brokenForSec, 180);
  assert.equal(store.status('c1')?.brokeAt, undefined);
});

test('tick only checks contracts that are due', async () => {
  fallback = 200; answers = [];
  const { store, r, advance } = setup();
  store.save(contract('a'));
  store.save(contract('b'));
  await r.tick();
  assert.equal(store.history('a').length, 1);
  advance(30);
  await r.tick();
  assert.equal(store.history('a').length, 1, 'not due yet');
  advance(31);
  await r.tick();
  assert.equal(store.history('a').length, 2);
  assert.equal(store.history('b').length, 2);
});

test('deactivated contracts are not checked', async () => {
  fallback = 200; answers = [];
  const { store, r } = setup();
  store.save(contract('a'));
  store.deactivate('a');
  await r.tick();
  assert.equal(store.history('a').length, 0);
  assert.equal(store.bySite('site-a').length, 0);
});
