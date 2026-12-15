// Checks that read Jira itself, and the roll-up: an Epic (or Initiative, or
// Campaign) is done while every child is done and every child's own outcome
// still holds. Plus the drafter's new probes and the "no rows lost" baseline.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogueDrafter, mentions, type SandboxFacts } from '../../src/agent/drafter.js';
import { Reconciler, type ReconcileEvent } from '../../src/contract/reconciler.js';
import { runCheck, TargetUnavailable, type JiraView, type TargetResolver } from '../../src/contract/runners.js';
import { ContractStore } from '../../src/contract/store.js';
import type { Contract, JiraCheck } from '../../src/contract/types.js';
import { JiraClient } from '../../src/jira/client.js';
import { jiraView, SystemTokens } from '../../src/jira/view.js';
import { SHOP_FACTS } from '../helpers.js';

const children: JiraCheck = { id: 'jira-children-done', title: 'Every child of SHOP-1 is done', kind: 'jira', probe: 'children-done', issueKey: 'SHOP-1' };
const bugs: JiraCheck = { id: 'jira-no-open-bugs', title: 'No open bugs', kind: 'jira', probe: 'no-open-linked-bugs', issueKey: 'SHOP-1' };

type Kid = { key: string; status: string; done: boolean };
function resolver(kids: Kid[], outcomes: Record<string, string> = {}, linkedBugs: { key: string; status: string }[] = []): TargetResolver {
  const no = (): never => { throw new TargetUnavailable('no sandbox'); };
  const view: JiraView = { children: async () => kids, openLinkedBugs: async () => linkedBugs };
  return { httpBase: no, pgConfig: no, container: no, jira: () => view, outcomeOf: (k) => outcomes[k] };
}

test('children-done holds when every child is done and every child outcome holds', async () => {
  const done = (key: string): Kid => ({ key, status: 'Done', done: true });
  const ok = await runCheck(children, resolver([done('SHOP-2'), done('SHOP-3')], { 'SHOP-2': 'holding' }));
  assert.equal(ok.ok, true);
  assert.equal(ok.observed, '2 of 2 children done');

  const open = await runCheck(children, resolver([done('SHOP-2'), { key: 'SHOP-3', status: 'In Progress', done: false }]));
  assert.equal(open.ok, false);
  assert.match(open.observed, /1 of 2 children done; open: SHOP-3 \(In Progress\)/, 'the reopen comment names the child');

  const rolled = await runCheck(children, resolver([done('SHOP-2'), done('SHOP-3')], { 'SHOP-3': 'broken' }));
  assert.equal(rolled.ok, false, 'a child that is Done in Jira but whose outcome broke does not count');
  assert.match(rolled.observed, /done but not holding: SHOP-3 \(outcome broken\)/);

  const none = await runCheck(children, resolver([]));
  assert.equal(none.ok, false);
  assert.match(none.observed, /no child work items/);
});

test('no-open-linked-bugs names the open bugs', async () => {
  assert.equal((await runCheck(bugs, resolver([]))).ok, true);
  const r = await runCheck(bugs, resolver([], {}, [{ key: 'SHOP-9', status: 'Open' }]));
  assert.equal(r.ok, false);
  assert.equal(r.observed, '1 open: SHOP-9 (Open)');
});

test('a Jira check without a fresh token is inconclusive, never a failure', async () => {
  const tokens = new SystemTokens();
  const no = (): never => { throw new TargetUnavailable('no sandbox'); };
  const t: TargetResolver = { httpBase: no, pgConfig: no, container: no, jira: () => jiraView('site-a', tokens, () => { throw new Error('unused'); }) };
  const r = await runCheck(children, t);
  assert.equal(r.inconclusive, true);
  assert.match(r.error ?? '', /waiting for a Jira token/);
});

test('system tokens: newest per site, in memory, dropped when expired or refused', async () => {
  let now = 1_000_000;
  const logs: string[] = [];
  const tokens = new SystemTokens({ now: () => now, maxAgeMs: 60_000, log: (l) => logs.push(l) });
  const jwt = (expSec: number) => `x.${Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url')}.y`;
  tokens.put('site-a', jwt(now / 1000 + 900));
  assert.ok(tokens.get('site-a'));
  assert.match(logs[0] ?? '', /valid for 900 s/);
  assert.doesNotMatch(logs.join(' '), /x\.ey/, 'never logs a token');
  now += 880_000;
  assert.equal(tokens.get('site-a'), undefined, 'expired (with 30 s to spare)');
  tokens.put('site-b', 'opaque-token');
  now += 61_000;
  assert.equal(tokens.get('site-b'), undefined, 'an opaque token is kept for maxAge only');
  tokens.put('site-c', 'opaque-2');
  const refused = new JiraClient({ cloudId: 'site-c', token: 'opaque-2', fetchFn: async () => new Response('no', { status: 401 }) });
  const r = await runCheck(children, { httpBase: () => '', pgConfig: () => ({}), container: () => '', jira: () => jiraView('site-c', tokens, () => refused) });
  assert.equal(r.inconclusive, true);
  assert.equal(tokens.get('site-c'), undefined, 'a refused token is dropped');
});

test('only a validated work item key goes into JQL', async () => {
  const sent: string[] = [];
  const jira = new JiraClient({ cloudId: 'c', token: 't', fetchFn: async (_u, init) => { sent.push(String(init?.body)); return Response.json({ issues: [] }); } });
  await jira.children('SHOP-1');
  assert.match(sent[0]!, /parent = SHOP-1 ORDER BY key/);
  await assert.rejects(jira.children('SHOP-1 OR project = HR'), /refused work item key/);
  await assert.rejects(jira.openLinkedBugs('x") OR ("'), /refused work item key/);
});

test('the roll-up: an Epic reopens when a child reopens, naming the child, and closes when it is done again', async () => {
  let now = Date.parse('2026-12-16T10:00:00Z');
  const store = new ContractStore();
  const events: ReconcileEvent[] = [];
  let kids: Kid[] = [{ key: 'SHOP-2', status: 'Done', done: true }, { key: 'SHOP-3', status: 'Done', done: true }];
  const r = new Reconciler({
    store, onEvent: (e) => { events.push(e); }, confirmDelayMs: 5_000, clock: () => new Date(now),
    targetsFor: async () => resolver(kids),
  });
  const epic: Contract = { id: 'e1', siteId: 's', issueKey: 'SHOP-1', outcome: 'Shop ready for the peak', type: 'verified', checks: [children], intervalSec: 60, version: 1, createdAt: '2026-12-16T00:00:00Z' };
  store.save(epic);
  await r.check('e1');
  assert.deepEqual(events.map((e) => e.type), ['became_true']);
  kids = [{ key: 'SHOP-2', status: 'Done', done: true }, { key: 'SHOP-3', status: 'Reopened', done: false }];
  now += 60_000; await r.check('e1');
  now += 6_000; await r.check('e1');
  assert.deepEqual(events.map((e) => e.type), ['became_true', 'broke']);
  const broke = events[1]!;
  assert.match(broke.verdict.evidence[0]!.observed, /open: SHOP-3 \(Reopened\)/);
  kids = [{ key: 'SHOP-2', status: 'Done', done: true }, { key: 'SHOP-3', status: 'Done', done: true }];
  now += 60_000; await r.check('e1');
  assert.deepEqual(events.map((e) => e.type), ['became_true', 'broke', 'restored']);
});

const facts: SandboxFacts = { ...SHOP_FACTS, rowCounts: { orders: 500 } };
const ids = (text: string, item = {}) => mentions(text, facts, item).wanted.map((p) => p.check.id);

test('drafting: parents get the children check first; bugs, speed and "no rows lost" map to checks', async () => {
  assert.deepEqual(ids('Shop platform ready for the holiday peak', { issueKey: 'MOBL-68', issueType: 'Epic' }), ['jira-children-done']);
  assert.deepEqual(ids('Every epic under this initiative is done and stays done. Customers never lose an order and the shop stays fast during peaks.', { issueKey: 'MOBL-67', issueType: 'Initiative' }),
    ['jira-children-done', 'rows-orders', 'http-health']);
  assert.deepEqual(ids('Launch the winter sale', { issueKey: 'MC-62', childCount: 3 }), ['jira-children-done'], 'anything with children');
  assert.deepEqual(ids('Release 2.4 ships with no open bugs', { issueKey: 'MOBL-70', issueType: 'Story' }), ['jira-no-open-bugs']);
  assert.deepEqual(ids('Every child of the epic is done', {}), [], 'no key, no Jira check');
  assert.deepEqual(ids("Ship the epic, but don't check the children", { issueKey: 'MOBL-68', issueType: 'Epic' }), [], 'a negated children check stays out');
  const keep = mentions('keep every order', facts).wanted[0]!;
  assert.equal(keep.check.title, 'Table orders keeps at least its 500 rows');
  assert.deepEqual((keep.check as { expect: unknown }).expect, { op: 'gte', value: 500 });
  const plain = mentions('and table orders', facts).wanted[0]!;
  assert.equal(plain.check.title, 'Table orders has rows', 'no baseline unless loss is mentioned');
  const fast = mentions('checkout must stay fast', facts).wanted[0]!;
  assert.equal(fast.check.title, 'App answers /health with 200 within 500 ms');
  const d = await new CatalogueDrafter().draft({ siteId: 's', issueKey: 'MOBL-68', summary: 'Shop platform ready', issueType: 'Epic' }, facts);
  assert.equal(d.checks[0]!.kind, 'jira');
});
