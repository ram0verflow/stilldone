// The Postgres upgrade restarts the sandbox on purpose: its checks wait instead of failing.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Reconciler, type ReconcileEvent } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import type { Contract } from '../../src/contract/types.js';
import { Maintenance } from '../../src/sandbox/maintenance.js';
import { fakeApp, targetsFor, type FakeApp } from '../helpers.js';

let app: FakeApp;
before(async () => { app = await fakeApp(); });
after(() => app.close());

const contract = (id: string, siteId: string): Contract => ({
  id, siteId, issueKey: `OPS-${id}`, outcome: 'Orders kept', type: 'verified', intervalSec: 60, version: 1, createdAt: '2026-12-21T00:00:00Z',
  checks: [{ id: 'up', title: 'App answers /health', kind: 'http', target: 'app', path: '/health' }],
});

test('during the upgrade a holding work item does not reopen, and the evidence says why it could not check', async () => {
  app.status.clear();
  const m = new Maintenance();
  const store = new ContractStore();
  const events: ReconcileEvent[] = [];
  const r = new Reconciler({ store, confirmDelayMs: 0, onEvent: (e) => { events.push(e); }, targetsFor: async (site) => m.guard(site, targetsFor(app)) });
  store.save(contract('a', 'site-a'));
  store.save(contract('b', 'site-b'));
  await r.check('a'); await r.check('b');
  assert.deepEqual(events.map((e) => e.type), ['became_true', 'became_true']);

  let open!: () => void;
  const gate = new Promise<void>((ok) => { open = ok; });
  const upgrade = m.around('site-a', 'upgrade-db', async () => { await gate; return 'upgraded'; });
  // The database restarts: everything would fail now.
  app.status.set('/health', 503);
  assert.equal(m.why('site-a'), 'the practice database is being upgraded to Postgres 16');
  await r.check('a'); await r.check('a');
  assert.equal(store.status('a')?.state, 'holding', 'still holding');
  assert.equal(store.status('a')?.inconclusive, true);
  const ev = store.history('a', 1)[0]!.evidence[0]!;
  assert.equal(ev.error, 'the practice database is being upgraded to Postgres 16');
  // Another site isn't under maintenance: its break counts.
  await r.check('b'); await r.check('b');
  assert.equal(store.status('b')?.state, 'broken');

  app.status.clear();
  open();
  assert.equal(await upgrade, 'upgraded');
  assert.equal(m.why('site-a'), undefined);
  await r.check('a');
  assert.equal(store.status('a')?.state, 'holding');
  assert.deepEqual(events.filter((e) => e.contract.siteId === 'site-a').map((e) => e.type), ['became_true'], 'site a never broke');
});

test('other actions are not maintenance, and a failed upgrade still ends it', async () => {
  const m = new Maintenance();
  await m.around('s', 'delete-orders', async () => { assert.equal(m.why('s'), undefined, 'a break is a break'); });
  await assert.rejects(m.around('s', 'upgrade-db', async () => { throw new Error('old database is back'); }), /old database/);
  assert.equal(m.why('s'), undefined);
});
