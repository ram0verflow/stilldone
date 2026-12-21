// The project page: only what the viewer can see, broken first; the sample tree is made once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractStore } from '../../src/contract/store.js';
import type { Contract } from '../../src/contract/types.js';
import { openDb } from '../../src/db.js';
import { overview, ProjectNotVisible, quickTest, seedSample, SAMPLE_LABEL, type ProjectJira, type SampleItem } from '../../src/project.js';

function fakeJira(o: { hidden?: string[]; project?: boolean; types?: { id: string; name: string; subtask: boolean; level?: number }[] } = {}) {
  const made: { summary: string; parentKey?: string; labels?: string[]; typeId: string }[] = [];
  let n = 100;
  const jira: ProjectJira = {
    projectVisible: async () => o.project ?? true,
    visible: async (keys) => new Set(keys.filter((k) => !(o.hidden ?? []).includes(k))),
    issueTypes: async () => o.types ?? [{ id: '1', name: 'Epic', subtask: false, level: 1 }, { id: '2', name: 'Task', subtask: false, level: 0 }, { id: '3', name: 'Sub-task', subtask: true, level: -1 }],
    labelled: async (_p, label) => (label === SAMPLE_LABEL ? made.map((m, i) => ({ key: `K-${100 + i}`, status: 'To Do', done: false })) : []),
    createIssue: async (f) => { made.push(f); return `K-${n++}`; },
  };
  return { jira, made };
}

function contract(id: string, issueKey: string, extra: Partial<Contract> = {}): Contract {
  return { id, siteId: 'site-1', issueKey, outcome: `Outcome of ${issueKey}`, type: 'verified', intervalSec: 60, version: 1, createdAt: '2026-12-16T00:00:00Z',
    checks: [{ id: 'http-health', title: 'App answers /health', kind: 'http', target: 'app', path: '/health', expectStatus: 200 }], ...extra };
}

test('overview lists only this project, only what the viewer can see, broken first', async () => {
  const store = new ContractStore(openDb());
  store.save(contract('a', 'K-1')); store.save(contract('b', 'K-2', { role: 'qa' })); store.save(contract('c', 'K-3'));
  store.save(contract('d', 'OTHER-1')); store.save({ ...contract('e', 'K-4'), siteId: 'site-2' });
  // K-2 broke
  (store as unknown as { db: { prepare(q: string): { run(...a: unknown[]): void } } }).db
    .prepare("UPDATE status SET state = CASE contract_id WHEN 'b' THEN 'broken' ELSE 'holding' END, failing = CASE contract_id WHEN 'b' THEN '[\"http-health\"]' ELSE '[]' END WHERE contract_id IN ('a', 'b')").run();
  const { jira } = fakeJira({ hidden: ['K-3'] });
  const r = await overview(store, 'site-1', 'K', jira);
  assert.deepEqual(r.rows.map((x) => x.issueKey), ['K-2', 'K-1']);
  assert.equal(r.rows[0]!.watchedBy, 'Still Done · QA');
  assert.deepEqual(r.rows[0]!.failing, ['App answers /health']);
  assert.deepEqual(r.summary, { watched: 2, holding: 1, broken: 1, notYet: 0 });
});

test('a project the viewer cannot see, or a malformed key, is refused', async () => {
  const store = new ContractStore(openDb());
  await assert.rejects(overview(store, 'site-1', 'K', fakeJira({ project: false }).jira), ProjectNotVisible);
  await assert.rejects(overview(store, 'site-1', 'k" OR 1=1', fakeJira().jira), ProjectNotVisible);
  await assert.rejects(seedSample('K', fakeJira({ project: false }).jira), ProjectNotVisible);
});

test('the sample tree is an Epic and three tasks, made once', async () => {
  const { jira, made } = fakeJira();
  const first = await seedSample('K', jira);
  assert.equal(first.created, true);
  assert.equal(made.length, 4);
  assert.equal(made[0]!.typeId, '1');
  assert.ok(made.slice(1).every((m) => m.parentKey === 'K-100' && m.typeId === '2' && m.labels?.includes(SAMPLE_LABEL)));
  assert.match(first.next.join('\n'), /Still Done · SRE.*\n.*Still Done · QA/);
  const again = await seedSample('K', jira);
  assert.equal(again.created, false);
  assert.equal(made.length, 4, 'nothing new on a second click');
});

test('without an Epic type the tasks are made on their own', async () => {
  const { jira, made } = fakeJira({ types: [{ id: '9', name: 'Story', subtask: false, level: 0 }] });
  const r = await seedSample('K', jira);
  assert.equal(made.length, 3);
  assert.ok(made.every((m) => !m.parentKey && m.typeId === '9'));
  assert.equal(r.keys.length, 3);
});

test('with watch, the sample tree gets each agent’s checks, children first and the Epic last', async () => {
  const { jira } = fakeJira();
  let seen: SampleItem[] = [];
  const r = await seedSample('K', jira, { watch: async (items) => { seen = items; } });
  assert.equal(r.watching, true);
  assert.deepEqual(r.keys, ['K-100', 'K-101', 'K-102', 'K-103']);
  assert.deepEqual(seen.map((i) => [i.issueKey, i.role]), [['K-101', 'sre'], ['K-102', 'qa'], ['K-103', 'sre'], ['K-100', 'pm']]);
  assert.deepEqual([seen[3]!.issueType, seen[3]!.childCount], ['Epic', 3]);
  assert.match(r.next.join('\n'), /K-101 is not true yet.*Upgrade the database to Postgres 16/);
  assert.match(r.next.join('\n'), /Delete the 100 newest orders.*K-102 and K-100 reopen/);
  assert.match(r.next.join('\n'), /assign K-103 to Still Done · SRE/);

  // A second click says whether the tree is watched.
  assert.equal((await seedSample('K', jira, { isWatched: () => true })).watching, true);
  const unwatched = await seedSample('K', jira, { isWatched: (k) => k !== 'K-100' });
  assert.equal(unwatched.watching, false);
  assert.match(unwatched.next[0]!, /Assign K-101 to Still Done · SRE/);
});

test('the answer does not wait for slow checks, and a failing watch still returns the tree', async () => {
  const slow = await seedSample('K', fakeJira().jira, { watch: () => new Promise(() => {}), waitMs: 10 });
  assert.equal(slow.created, true);
  const failing = await seedSample('K', fakeJira().jira, { watch: async () => { throw new Error('sandbox down'); } });
  assert.equal(failing.keys.length, 4);
});

test('the quick test ticks each step from the sample tree\'s own history', async () => {
  const store = new ContractStore(openDb());
  const at = (min: number) => new Date(Date.parse('2026-12-21T10:00:00Z') + min * 60_000).toISOString();
  const verdict = (id: string, min: number, holds: boolean, inconclusive = false) => store.recordVerdict({
    contractId: id, holds, ...(inconclusive ? { inconclusive } : {}), at: at(min),
    evidence: [{ checkId: 'x', ok: holds, observed: '', expected: '', at: at(min), ms: 1 }],
  });
  const sql = (id: string) => ({ id, title: id, kind: 'sql' as const, target: 'db', query: 'select 1', expect: { op: 'gte' as const, value: 1 } });
  store.save(contract('epic', 'K-100', { sample: true, role: 'pm', checks: [{ id: 'jira-children-done', title: 'children', kind: 'jira', probe: 'children-done', issueKey: 'K-100' }] }));
  store.save(contract('db', 'K-101', { sample: true, role: 'sre', checks: [sql('pg-version')] }));
  store.save(contract('orders', 'K-102', { sample: true, role: 'qa', checks: [sql('rows-orders')] }));
  store.save(contract('web', 'K-103', { sample: true, role: 'sre', checks: [{ id: 'url-www-atlassian-com', title: 'web', kind: 'url', url: 'https://www.atlassian.com/' }] as Contract['checks'] }));
  store.save(contract('elsewhere', 'K-1'));

  let q = quickTest(store, 'site-1', 'K');
  assert.deepEqual(q.keys, { epic: 'K-100', db: 'K-101', orders: 'K-102', web: 'K-103' });
  assert.deepEqual(q.steps, { created: true, madeTrue: false, epicClosed: false, broke: false, fixed: false, agentDrafted: false });
  assert.deepEqual(quickTest(store, 'site-1', 'OTHER').steps.created, false);

  verdict('db', 0, false); verdict('orders', 0, true);
  verdict('orders', 1, false, true); // the upgrade: couldn't check, not a break
  verdict('db', 2, true); verdict('orders', 2, true); verdict('epic', 2, true);
  q = quickTest(store, 'site-1', 'K');
  assert.equal(q.steps.madeTrue, true);
  assert.equal(q.steps.epicClosed, true);
  assert.equal(q.steps.broke, false, 'an inconclusive stretch is not a break');

  verdict('orders', 3, false);
  q = quickTest(store, 'site-1', 'K');
  assert.equal(q.steps.broke, true);
  assert.equal(q.steps.fixed, false);
  verdict('orders', 4, true);
  assert.equal(quickTest(store, 'site-1', 'K').steps.fixed, true);

  // An agent's approved checks replace the sample's on the storefront task.
  const mine = contract('web-2', 'K-103', { role: 'sre' });
  store.save(mine); store.supersede(mine);
  q = quickTest(store, 'site-1', 'K');
  assert.equal(q.steps.agentDrafted, true);
  assert.equal(q.keys.web, 'K-103');
});
