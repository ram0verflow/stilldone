import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Reconciler, type ReconcileEvent } from '../../src/contract/reconciler.js';
import { TargetUnavailable, type TargetResolver } from '../../src/contract/runners.js';
import { ContractStore } from '../../src/contract/store.js';
import type { Contract } from '../../src/contract/types.js';
import { fakeApp, targetsFor, type FakeApp } from '../helpers.js';

let app: FakeApp;
before(async () => { app = await fakeApp(); });
after(() => app.close());

function contract(id = 'c1', siteId = 'site-a', intervalSec = 60): Contract {
  return {
    id, siteId, issueKey: `OPS-${id}`, outcome: 'API answers', type: 'verified',
    checks: [{ id: 'up', title: 'API answers 200', kind: 'http', target: 'app', path: '/health' }],
    intervalSec, version: 1, createdAt: '2026-12-14T00:00:00Z',
  };
}

function setup(targets?: () => Promise<TargetResolver>) {
  let now = Date.parse('2026-12-14T10:00:00Z');
  const store = new ContractStore();
  const events: ReconcileEvent[] = [];
  const r = new Reconciler({
    store, onEvent: (e) => { events.push(e); }, confirmDelayMs: 5_000, retryMs: 30_000,
    targetsFor: targets ?? (async () => targetsFor(app)),
    clock: () => new Date(now),
  });
  return { store, events, r, advance: (sec: number) => { now += sec * 1000; } };
}

const types = (es: ReconcileEvent[]) => es.map((e) => e.type);

test('a holding contract breaks only after a second failing check, then restores with its duration', async () => {
  app.status.clear();
  const { store, events, r, advance } = setup();
  store.save(contract());
  await r.check('c1');
  assert.deepEqual(types(events), ['became_true']);

  app.status.set('/health', 500);
  advance(60);
  assert.equal((await r.check('c1'))?.state, 'suspect');
  assert.deepEqual(types(events), ['became_true'], 'one failure is only suspicious');
  advance(5);
  const broken = await r.check('c1');
  assert.equal(broken?.state, 'broken');
  assert.deepEqual(broken?.failing, ['up']);
  advance(30);
  await r.check('c1');
  assert.deepEqual(types(events), ['became_true', 'broke'], 'staying broken is not news');

  app.status.clear();
  advance(30);
  await r.check('c1');
  assert.deepEqual(types(events), ['became_true', 'broke', 'restored']);
  const restored = events.at(-1);
  assert.equal(restored?.type === 'restored' && restored.brokenForSec, 60);
});

test('a failure that clears on the confirming check never reopens anything', async () => {
  app.status.clear();
  const { store, events, r, advance } = setup();
  store.save(contract());
  await r.check('c1');
  app.status.set('/health', 503);
  advance(60);
  await r.check('c1');
  app.status.clear();
  advance(5);
  assert.equal((await r.check('c1'))?.state, 'holding');
  assert.deepEqual(types(events), ['became_true']);
});

test('a contract that was never true says so once, then stays quiet until it becomes true', async () => {
  app.status.set('/health', 500);
  const { store, events, r, advance } = setup();
  store.save(contract());
  assert.equal((await r.check('c1'))?.state, 'not_yet');
  assert.deepEqual(types(events), ['not_yet'], 'marks the work item for the workflow validator');
  advance(60);
  await r.check('c1');
  assert.deepEqual(types(events), ['not_yet'], 'staying not true is not news');
  app.status.clear();
  advance(60);
  await r.check('c1');
  assert.deepEqual(types(events), ['not_yet', 'became_true']);
});

test('no sandbox or no Docker is inconclusive: nothing breaks, nothing reopens', async () => {
  app.status.clear();
  let down = false;
  const { store, events, r, advance } = setup(async () => {
    if (down) throw new TargetUnavailable('Docker is unavailable');
    return targetsFor(app);
  });
  store.save(contract());
  await r.check('c1');
  down = true;
  for (let i = 0; i < 3; i++) {
    advance(60);
    const s = await r.check('c1');
    assert.equal(s?.state, 'holding');
    assert.equal(s?.inconclusive, true);
  }
  down = false;
  advance(60);
  const s = await r.check('c1');
  assert.equal(s?.inconclusive, undefined);
  assert.deepEqual(types(events), ['became_true']);
});

test('concurrent checks of one contract produce one event, not two', async () => {
  // Audit H4: a click and the timer checking at once queued two reopens.
  app.status.clear();
  const { store, events, r, advance } = setup();
  store.save(contract());
  await r.check('c1');
  app.status.set('/health', 500);
  advance(60);
  await Promise.all([r.check('c1'), r.check('c1'), r.check('c1')]);
  assert.deepEqual(types(events), ['became_true'], 'checks in the same instant only make it suspect');
  advance(5);
  await Promise.all([r.check('c1'), r.check('c1'), r.check('c1')]);
  assert.deepEqual(types(events), ['became_true', 'broke']);
});

test('history merges identical results, so storage stays small', async () => {
  app.status.clear();
  const { store, r, advance } = setup();
  store.save(contract());
  for (let i = 0; i < 50; i++) { await r.check('c1'); advance(60); }
  const h = store.history('c1');
  assert.equal(h.length, 1);
  assert.equal(h[0]?.seen, 50);
  assert.equal(store.status('c1')?.checks, 50);
});

test('tick checks due contracts, fairly across sites, and skips deactivated ones', async () => {
  app.status.clear();
  const { store, r, advance } = setup();
  for (let i = 0; i < 12; i++) store.save(contract(`busy${i}`, 'busy-site'));
  store.save(contract('quiet', 'quiet-site'));
  store.save(contract('gone', 'quiet-site'));
  store.deactivate('gone');
  const due = store.due(new Date(Date.parse('2026-12-14T10:00:00Z')), 6, 5);
  assert.ok(due.some((c) => c.id === 'quiet'), 'a busy site cannot starve another');
  assert.ok(!due.some((c) => c.id === 'gone'));
  await r.tick();
  await r.tick();
  await r.tick();
  assert.equal(store.status('quiet')?.checks, 1);
  assert.equal(store.status('gone')?.checks, 0);
  advance(30);
  await r.tick();
  assert.equal(store.status('quiet')?.checks, 1, 'not due again yet');
});

test('a superseded contract is not checked', async () => {
  app.status.clear();
  const { store, r } = setup();
  const a = contract('a');
  const b = { ...contract('b'), issueKey: a.issueKey };
  store.save(a);
  store.save(b);
  assert.deepEqual(store.supersede(b), ['a']);
  assert.equal(await r.check('a'), undefined);
  assert.deepEqual(store.forIssue('site-a', a.issueKey).map((c) => c.id), ['b']);
});

test("one site's checks run one at a time", async () => {
  app.status.clear();
  const inFlight = new Map<string, number>();
  const most = new Map<string, number>();
  let site = '';
  const { store, r } = setup(async () => {
    // evaluate() asks for targets first thing, so this is "a check is running".
    const s = site;
    inFlight.set(s, (inFlight.get(s) ?? 0) + 1);
    most.set(s, Math.max(most.get(s) ?? 0, inFlight.get(s)!));
    await new Promise((res) => setTimeout(res, 20));
    inFlight.set(s, inFlight.get(s)! - 1);
    return targetsFor(app);
  });
  for (const id of ['a1', 'a2', 'a3']) store.save(contract(id, 'site-a'));
  const run = (id: string, s: string) => { site = s; return r.check(id); };
  await Promise.all([run('a1', 'site-a'), run('a2', 'site-a'), run('a3', 'site-a')]);
  assert.equal(most.get('site-a'), 1, 'never two checks of one site at once');
});
