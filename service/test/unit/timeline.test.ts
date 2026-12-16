// The panel's history: held, broke, came back, in plain words, from real checks.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import { timelineOf } from '../../src/contract/timeline.js';
import type { Contract } from '../../src/contract/types.js';
import { openDb } from '../../src/db.js';
import { fakeApp, targetsFor, type FakeApp } from '../helpers.js';

let app: FakeApp;
before(async () => { app = await fakeApp(); });
after(() => app.close());

test('the timeline shows each stretch of the same result, newest first, with what failed', async () => {
  let now = Date.parse('2026-12-16T10:00:00Z');
  const contracts = new ContractStore(openDb());
  const r = new Reconciler({ store: contracts, clock: () => new Date(now), confirmDelayMs: 0, targetsFor: async () => targetsFor(app), onEvent: () => {} });
  const c: Contract = {
    id: 'c1', siteId: 's', issueKey: 'MOBL-82', outcome: 'Storefront answers', type: 'verified',
    checks: [{ id: 'http-health', title: 'App answers /health with 200', kind: 'http', target: 'app', path: '/health', expectStatus: 200 }],
    intervalSec: 60, version: 1, createdAt: new Date(now).toISOString(),
  };
  contracts.save(c);
  app.status.set('/health', 200);
  await r.check('c1'); now += 60_000; await r.check('c1');
  now += 60_000; app.status.set('/health', 503);
  await r.check('c1'); now += 60_000; await r.check('c1');
  now += 60_000; app.status.set('/health', 200);
  await r.check('c1');

  const t = timelineOf(c, contracts.history('c1', 8));
  assert.deepEqual(t.map((x) => x.state), ['held', 'failed', 'held']);
  assert.equal(t[2]!.checks, 2, 'identical results merge into one stretch');
  assert.equal(t[1]!.failing[0]!.title, 'App answers /health with 200');
  assert.match(t[1]!.failing[0]!.observed, /503/);
  assert.equal(t[1]!.from, '2026-12-16T10:02:00.000Z');
  assert.deepEqual(t[0]!.failing, []);
});
