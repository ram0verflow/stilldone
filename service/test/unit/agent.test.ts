// The agent's conversation with Jira: drafting, edits, approval, verification,
// and what reaches Jira. Each audit finding about the agent has a test here.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { StillDoneAgent, when, type Caller } from '../../src/agent/agent.js';
import { CatalogueDrafter } from '../../src/agent/drafter.js';
import { TaskStore } from '../../src/a2a/tasks.js';
import type { A2AMessage, A2ATask } from '../../src/a2a/types.js';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import { openDb } from '../../src/db.js';
import { Outbox } from '../../src/jira/outbox.js';
import { fakeApp, SHOP_FACTS, targetsFor, type FakeApp } from '../helpers.js';

let app: FakeApp;
before(async () => { app = await fakeApp(); });
after(() => app.close());

function setup(o: { maxContracts?: number } = {}) {
  let now = Date.parse('2026-12-14T10:00:00Z');
  const clock = () => new Date(now);
  const db = openDb();
  const contracts = new ContractStore(db);
  const tasks = new TaskStore(db);
  const outbox = new Outbox(db, () => now);
  let agent: StillDoneAgent;
  const reconciler = new Reconciler({
    store: contracts, clock, confirmDelayMs: 0, targetsFor: async () => targetsFor(app), onEvent: (e) => agent.onContractEvent(e),
  });
  agent = new StillDoneAgent({
    tasks, contracts, reconciler, outbox, clock, drafter: new CatalogueDrafter(),
    prepare: async () => {}, facts: async () => SHOP_FACTS, ...(o.maxContracts ? { maxContractsPerSite: o.maxContracts } : {}),
  });
  return { agent, contracts, tasks, outbox, reconciler, advance: (sec: number) => { now += sec * 1000; } };
}

const SITE: Caller = { siteId: 'site-1' };
const text = (t: A2ATask) => t.status.message.parts.map((p) => ('text' in p ? p.text : '')).join('');
const assign = (key: string, summary: string, description?: string): A2AMessage => ({
  role: 'ROLE_USER', messageId: `m-${Math.random()}`,
  parts: [{ text: `You have been assigned to ${key}` }, { data: { userAccountId: 'judge-1', invocationType: 'ISSUE_ASSIGNMENT', issue: { id: '1', fields: { key, summary, ...(description ? { description } : {}) } } } }],
});
const reply = (contextId: string, t: string): A2AMessage => ({ role: 'ROLE_USER', messageId: `m-${Math.random()}`, contextId, parts: [{ text: t }] });

/** Assigns a work item and waits for the draft. */
async function drafted(s: ReturnType<typeof setup>, key: string, summary: string, description?: string): Promise<A2ATask> {
  const first = await s.agent.sendMessage(assign(key, summary, description), SITE);
  assert.equal(first.status.state, 'TASK_STATE_WORKING', 'answers at once while it drafts');
  await s.agent.idle();
  return s.agent.getTask(first.id, SITE)!;
}

async function say(s: ReturnType<typeof setup>, contextId: string, t: string): Promise<A2ATask> {
  const r = await s.agent.sendMessage(reply(contextId, t), SITE);
  await s.agent.idle();
  return s.agent.getTask(r.id, SITE)!;
}

test('approving works when Jira sends no user on follow-up messages (audit C1)', async () => {
  app.status.clear();
  const s = setup();
  const d = await drafted(s, 'OPS-1', 'Update postgres to v16 and keep the orders');
  assert.equal(d.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(text(d), /Postgres runs version 16/);
  assert.match(text(d), /Table orders has rows/);
  // Follow-ups carry only a contextId and text; the caller has no principal.
  const done = await say(s, d.contextId, 'approve');
  assert.equal(done.contextId, d.contextId, 'stays in the same conversation');
  assert.equal(done.id, d.id);
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  const [c] = s.contracts.bySite(SITE.siteId);
  assert.equal(c?.approvedBy, 'judge-1', 'the user recorded when the conversation started');
});

test('only a bare approval approves; anything else is an edit (audit H9)', async () => {
  const s = setup();
  const d = await drafted(s, 'OPS-2', 'Shop API health endpoint answers');
  const edited = await say(s, d.contextId, 'ok but also check table orders');
  assert.equal(edited.status.state, 'TASK_STATE_INPUT_REQUIRED', 'not approved');
  assert.match(text(edited), /added "Table orders has rows"/);
  const removed = await say(s, d.contextId, "don't check the health endpoint");
  assert.match(text(removed), /removed "App answers \/health/);
  assert.doesNotMatch(text(removed), /^\d+\. App answers \/health/m);
  const every = await say(s, d.contextId, 'every 5 min');
  assert.match(text(every), /every 5 min/);
  const confused = await say(s, d.contextId, 'hmm what about the weather');
  assert.match(text(confused), /didn't understand/);
  assert.equal(s.contracts.bySite(SITE.siteId).length, 0, 'nothing approved yet');
  const noThanks = await say(s, d.contextId, 'no thanks, use table orders instead');
  assert.equal(noThanks.status.state, 'TASK_STATE_INPUT_REQUIRED', '"no thanks, ..." is an edit, not a decline');
  const declined = await say(s, d.contextId, 'no');
  assert.equal(declined.status.state, 'TASK_STATE_COMPLETED', 'Jira shows REJECTED as "paused"');
  assert.match(text(declined), /won't track/);
});

test('remove N drops that check', async () => {
  const s = setup();
  const d = await drafted(s, 'OPS-3', 'Upgrade Postgres to 16, keep table orders');
  const r = await say(s, d.contextId, 'remove 2');
  assert.match(text(r), /^Removed "Table orders has rows"\./m, 'says which check went');
  assert.doesNotMatch(text(r), /^\d+\. Table orders/m, 'and the draft no longer lists it');
});

test('when nothing can be checked, it asks instead of guessing; "sign off" makes it attested', async () => {
  const s = setup();
  const d = await drafted(s, 'TEAM-1', 'Team agrees on the new on-call rota');
  assert.equal(d.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(text(d), /couldn't find anything/);
  assert.match(text(d), /sign off/);
  const nothing = await say(s, d.contextId, 'approve');
  assert.match(text(nothing), /nothing to approve/);
  const signed = await say(s, d.contextId, 'sign off');
  assert.match(text(signed), /Attested/);
  const done = await say(s, d.contextId, 'approve');
  assert.match(text(done), /Done, with receipts/);
  const [c] = s.contracts.bySite(SITE.siteId);
  assert.equal(c?.checks[0]?.kind === 'attestation' && c.checks[0].signedBy, 'judge-1');
  // 31 days later the sign-off has expired: reopen with the reason.
  s.outbox.claim(SITE.siteId, 50).forEach((i) => s.outbox.done(i.id));
  s.advance(31 * 86_400);
  await s.reconciler.check(c!.id);
  await s.reconciler.check(c!.id);
  const [item] = s.outbox.pending(SITE.siteId);
  assert.equal(item?.kind, 'reopen');
  assert.match(item!.text, /sign-off expired/);
});

test('not true yet only marks the work item for the validator, then closes it; a later break reopens it', async () => {
  app.status.set('/health', 503);
  const s = setup();
  const d = await drafted(s, 'OPS-4', 'Checkout API health endpoint answers');
  const done = await say(s, d.contextId, 'approve');
  assert.match(text(done), /Not true yet/);
  assert.deepEqual(s.outbox.pending(SITE.siteId).map((i) => [i.kind, i.text]), [['mark', '']], 'no comment, no move: only the outcome mark');
  s.outbox.claim(SITE.siteId).forEach((i) => s.outbox.done(i.id));
  const [c] = s.contracts.bySite(SITE.siteId);
  app.status.clear();
  await s.reconciler.check(c!.id);
  assert.deepEqual(s.outbox.pending(SITE.siteId).map((i) => i.kind), ['close']);
  assert.match(s.outbox.pending(SITE.siteId)[0]!.text, /true now/);
  s.outbox.claim(SITE.siteId).forEach((i) => s.outbox.done(i.id));
  app.status.set('/health', 500);
  await s.reconciler.check(c!.id);
  await s.reconciler.check(c!.id);
  assert.deepEqual(s.outbox.pending(SITE.siteId).map((i) => i.kind), ['reopen']);
  app.status.clear();
});

test('a contract true at approval also moves the work item to done (audit M6)', async () => {
  app.status.clear();
  const s = setup();
  const d = await drafted(s, 'OPS-5', 'Checkout API health endpoint answers');
  await say(s, d.contextId, 'approve');
  assert.deepEqual(s.outbox.pending(SITE.siteId).map((i) => [i.kind, i.issueKey]), [['close', 'OPS-5']]);
});

test('re-assigning a work item replaces its contract instead of adding a second (audit M2)', async () => {
  app.status.clear();
  const s = setup();
  const a = await drafted(s, 'OPS-6', 'Checkout API health endpoint answers');
  await say(s, a.contextId, 'approve');
  const b = await drafted(s, 'OPS-6', 'Checkout API health endpoint answers within 300 ms');
  await say(s, b.contextId, 'approve');
  const active = s.contracts.forIssue(SITE.siteId, 'OPS-6');
  assert.equal(active.length, 1);
  assert.match(active[0]!.checks[0]!.title, /300 ms/);
});

test('a retry after declining remembers the work item (audit M3)', async () => {
  const s = setup();
  const d = await drafted(s, 'OPS-7', 'Upgrade Postgres to 16');
  await say(s, d.contextId, 'no');
  const again = await say(s, d.contextId, 'try again');
  assert.equal(again.contextId, d.contextId);
  assert.notEqual(again.id, d.id, 'a terminal task is never reused');
  assert.match(text(again), /Postgres runs version 16/);
});

test('cancelling during verification stops tracking and is not overwritten', async () => {
  app.status.clear();
  const s = setup();
  const d = await drafted(s, 'OPS-8', 'Checkout API health endpoint answers');
  const working = await s.agent.sendMessage(reply(d.contextId, 'approve'), SITE);
  assert.equal(working.status.state, 'TASK_STATE_WORKING');
  const canceled = s.agent.cancelTask(working.id, SITE);
  assert.ok(typeof canceled === 'object' && canceled.status.state === 'TASK_STATE_CANCELED');
  await s.agent.idle();
  assert.equal(s.agent.getTask(working.id, SITE)?.status.state, 'TASK_STATE_CANCELED');
  assert.equal(s.contracts.bySite(SITE.siteId).length, 0);
});

test('a restart finishes work left mid-flight (audit M4)', async () => {
  app.status.clear();
  const s = setup();
  const d = await drafted(s, 'OPS-9', 'Checkout API health endpoint answers');
  // Simulate a crash right after approval: the task is WORKING with a contract, nothing running.
  const working = await s.agent.sendMessage(reply(d.contextId, 'approve'), SITE);
  assert.equal(working.status.state, 'TASK_STATE_WORKING');
  s.agent.recover();
  await s.agent.idle();
  assert.equal(s.agent.getTask(d.id, SITE)?.status.state, 'TASK_STATE_COMPLETED');
});

test("users can't read each other's conversations when Jira names the user (audit M8)", async () => {
  const s = setup();
  const d = await drafted(s, 'OPS-10', 'Upgrade Postgres to 16');
  assert.ok(s.agent.getTask(d.id, { siteId: SITE.siteId, principal: 'judge-1' }));
  assert.equal(s.agent.getTask(d.id, { siteId: SITE.siteId, principal: 'someone-else' }), undefined);
  assert.equal(s.agent.getTask(d.id, { siteId: 'other-site' }), undefined);
  const hijack = await s.agent.sendMessage(reply(d.contextId, 'approve'), { siteId: SITE.siteId, principal: 'someone-else' });
  assert.equal(hijack.contextId, d.contextId, 'never a new context for a message that names one');
  assert.match(text(hijack), /don't have this conversation/);
  assert.equal(s.contracts.bySite(SITE.siteId).length, 0);
});

test('a site can only track so many outcomes', async () => {
  app.status.clear();
  const s = setup({ maxContracts: 1 });
  const a = await drafted(s, 'OPS-11', 'Checkout API health endpoint answers');
  await say(s, a.contextId, 'approve');
  const b = await drafted(s, 'OPS-12', 'Checkout API health endpoint answers');
  const r = await say(s, b.contextId, 'approve');
  assert.match(text(r), /already tracks 1 outcomes/);
  assert.equal(s.contracts.bySite(SITE.siteId).length, 1);
});

test('reopen comments give the time in words, not an ISO timestamp', () => {
  assert.equal(when('2026-12-15T02:45:46.638Z'), '02:45 UTC on 15 Dec 2026');
});
