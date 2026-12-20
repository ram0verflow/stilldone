// The Still Done team: the PM, SRE and QA agents draft only the checks they
// own, name the teammate for the rest, sign their own comments, and keep
// their conversations apart.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { StillDoneAgent, type Caller } from '../../src/agent/agent.js';
import { CatalogueDrafter } from '../../src/agent/drafter.js';
import { ownerOf } from '../../src/agent/roles.js';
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

const drafter = new CatalogueDrafter();
const ids = async (role: 'pm' | 'sre' | 'qa' | undefined, summary: string, extra: { issueType?: string } = {}) => {
  const d = await drafter.draft({ siteId: 's', issueKey: 'K-1', summary, ...extra, ...(role ? { role } : {}) }, SHOP_FACTS);
  return { checks: d.checks.map((c) => c.id), handoff: d.handoff ?? [], interval: d.intervalSec };
};

test('each teammate drafts only its own checks and names the owner of the rest', async () => {
  const text = 'Upgrade Postgres to 16, no orders are lost, /health within 300 ms';
  const all = await ids(undefined, text);
  assert.deepEqual(all.checks.sort(), ['http-health', 'pg-version', 'rows-orders'].sort());

  const sre = await ids('sre', text);
  assert.deepEqual(sre.checks.sort(), ['http-health', 'pg-version']);
  assert.deepEqual(sre.handoff.map((h) => h.role), ['qa']);
  assert.equal(sre.interval, 30);

  const qa = await ids('qa', text);
  assert.deepEqual(qa.checks, ['rows-orders']);
  assert.deepEqual(new Set(qa.handoff.map((h) => h.role)), new Set(['sre']));
});

test('the PM keeps an Epic or Initiative to the work under it', async () => {
  const pm = await ids('pm', 'Winter sale is live', { issueType: 'Initiative' });
  assert.deepEqual(pm.checks, ['jira-children-done']);
  const sre = await ids('sre', 'Winter sale is live', { issueType: 'Initiative' });
  assert.deepEqual(sre.checks, []);
  assert.deepEqual(sre.handoff.map((h) => h.role), ['pm']);
});

test('every catalogue check has an owner', () => {
  assert.equal(ownerOf({ id: 'x', title: '', kind: 'exec', target: 'db', cmd: ['x'], stdout: { op: 'gte', value: 1 } }), 'sre');
  assert.equal(ownerOf({ id: 'x', title: '', kind: 'attestation', validForDays: 30 }), 'pm');
  assert.equal(ownerOf({ id: 'x', title: '', kind: 'url', url: 'https://a.b/', expectStatus: 200, bodyIncludes: 'Sale' }), 'qa');
});

function setup() {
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
  agent = new StillDoneAgent({ tasks, contracts, reconciler, outbox, clock, drafter, prepare: async () => {}, facts: async () => SHOP_FACTS });
  return { agent, contracts, outbox };
}
const text = (t: A2ATask) => t.status.message.parts.map((p) => ('text' in p ? p.text : '')).join('');
const assign = (key: string, summary: string): A2AMessage => ({
  role: 'ROLE_USER', messageId: `m-${Math.random()}`,
  parts: [{ text: `You have been assigned to ${key}` }, { data: { userAccountId: 'judge-1', invocationType: 'ISSUE_ASSIGNMENT', issue: { id: '1', fields: { key, summary } } } }],
});
const reply = (contextId: string, t: string): A2AMessage => ({ role: 'ROLE_USER', messageId: `m-${Math.random()}`, contextId, parts: [{ text: t }] });

test('the SRE agent drafts, hands off, and signs its own contract and comments', async () => {
  app.status.clear();
  const s = setup();
  const SRE: Caller = { siteId: 'site-1', role: 'sre' };
  const first = await s.agent.sendMessage(assign('K-7', 'Upgrade Postgres to 16 and no orders are lost'), SRE);
  await s.agent.idle();
  const draft = s.agent.getTask(first.id, SRE)!;
  assert.match(text(draft), /Postgres runs version 16/);
  assert.doesNotMatch(text(draft), /^\d\. Table orders/m);
  assert.match(text(draft), /Still Done · QA's job/);

  // Another teammate can't continue this conversation.
  const stranger = await s.agent.sendMessage(reply(first.contextId, 'approve'), { siteId: 'site-1', role: 'qa' });
  assert.equal(stranger.status.state, 'TASK_STATE_COMPLETED');
  assert.match(text(stranger), /don't have this conversation/);

  // "and table orders" is QA's, so the SRE agent doesn't add it.
  const edited = await s.agent.sendMessage(reply(first.contextId, 'and table orders'), SRE);
  await s.agent.idle();
  assert.match(text(s.agent.getTask(edited.id, SRE)!), /Still Done · QA's job/);

  const ok = await s.agent.sendMessage(reply(first.contextId, 'approve'), SRE);
  await s.agent.idle();
  const c = s.contracts.forIssue('site-1', 'K-7')[0]!;
  assert.equal(c.role, 'sre');
  assert.deepEqual(c.checks.map((x) => x.id), ['pg-version']);
  assert.ok(s.agent.getTask(ok.id, SRE));
  const comments = s.outbox.pending('site-1').map((o) => o.text).join('\n');
  assert.doesNotMatch(comments, /^Still Done:/m);
  if (comments) assert.match(comments, /^Still Done · SRE:/m);
});

test('a specialist with nothing of its own says what it watches', async () => {
  const s = setup();
  const QA: Caller = { siteId: 'site-1', role: 'qa' };
  const first = await s.agent.sendMessage(assign('K-8', 'Upgrade Postgres to 16'), QA);
  await s.agent.idle();
  const t = s.agent.getTask(first.id, QA)!;
  assert.equal(t.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(text(t), /Nothing in K-8 is mine to watch\. As Still Done · QA I watch/);
  assert.match(text(t), /Still Done · SRE's job/);
});

test('the sample tree’s checks are the agent’s own draft, approved by the clicker, marked as the sample’s, and replaced by an approval', async () => {
  app.status.clear();
  const s = setup();
  const id = await s.agent.adopt('site-1', { issueKey: 'K-9', summary: 'The API stays healthy', role: 'qa' }, 'judge-1');
  assert.ok(id);
  const c = s.contracts.get(id)!;
  assert.equal(c.sample, true);
  assert.equal(c.role, 'qa');
  assert.equal(c.approvedBy, 'judge-1');
  assert.deepEqual(c.checks.map((x) => x.id), ['http-health']);
  assert.equal(s.contracts.status(id)?.state, 'holding', 'checked at once, so it closes without waiting');
  const close = s.outbox.pending('site-1').find((o) => o.issueKey === 'K-9')!;
  assert.match(close.text, /^Still Done · QA: the outcome is true now/);
  assert.match(close.text, /set up by the sample release tree/);

  // Assigning it to the agent and approving replaces the sample's checks with the person's own.
  const QA: Caller = { siteId: 'site-1', role: 'qa' };
  const first = await s.agent.sendMessage(assign('K-9', 'The API stays healthy'), QA);
  await s.agent.idle();
  await s.agent.sendMessage(reply(first.contextId, 'approve'), QA);
  await s.agent.idle();
  const active = s.contracts.forIssue('site-1', 'K-9').filter((x) => s.contracts.isActive(x.id));
  assert.equal(active.length, 1);
  assert.equal(active[0]!.sample, undefined);
});

test('a work item with nothing for that agent to watch sets up nothing', async () => {
  const s = setup();
  assert.equal(await s.agent.adopt('site-1', { issueKey: 'K-10', summary: 'Upgrade Postgres to 16', role: 'qa' }), undefined);
  assert.equal(s.contracts.forIssue('site-1', 'K-10').length, 0);
});
