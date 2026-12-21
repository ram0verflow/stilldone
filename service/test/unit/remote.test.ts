// The remote service end to end, in one process: a signed Forge Invocation
// Token, Jira's A2A calls, the agent's draft → approve → verify flow, a break
// in the "sandbox", and the outbox reopening the work item through Jira REST.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { StillDoneAgent } from '../../src/agent/agent.js';
import { CatalogueDrafter } from '../../src/agent/drafter.js';
import { TaskStore } from '../../src/a2a/tasks.js';
import { verifyFit, FitError, type FitClaims } from '../../src/auth/fit.js';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import { openDb } from '../../src/db.js';
import { JiraClient } from '../../src/jira/client.js';
import { Outbox } from '../../src/jira/outbox.js';
import { createServer, PANEL_MODULE_KEY } from '../../src/server.js';
import { InstallationStore } from '../../src/tenants.js';
import { RovoActions, type JiraReader } from '../../src/rovo/actions.js';
import { SystemTokens } from '../../src/jira/view.js';
import { fakeApp, SHOP_FACTS, targetsFor, type FakeApp } from '../helpers.js';

const APP = 'ari:cloud:ecosystem::app/11111111-2222-3333-4444-555555555555';
const SITE = 'aaaaaaaa-0000-0000-0000-000000000001';
const OTHER_SITE = 'bbbbbbbb-0000-0000-0000-000000000002';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
/** The fake sandbox's slow action waits for this. */
let openSlowGate!: () => void;
const slowGate = new Promise<void>((r) => { openSlowGate = r; });

type FitOpts = Partial<FitClaims> & { site?: string; alg?: string; key?: KeyObject; kid?: string; module?: string; moduleType?: string; issue?: string };

/** A signed token. Defaults to a backend call (the agent connector's endpoint) with no user, as Jira's agent calls may have. */
function fit(over: FitOpts = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const { site = SITE, alg = 'RS256', key = privateKey, kid = 'k1', module = 'still-done-agent', moduleType, issue, ...claims } = over;
  const panel = module === PANEL_MODULE_KEY;
  const body: FitClaims = {
    iss: 'forge/invocation-token', aud: APP, exp: now + 300, nbf: now - 5,
    app: { id: APP, installationId: `ari:cloud:ecosystem::installation/${site}`, module: { type: moduleType ?? (panel ? 'jira:issuePanel' : 'core:endpoint'), key: module } },
    context: { cloudId: site, ...(issue ? { extension: { issue: { key: issue } } } : {}) },
    ...(panel ? { principal: 'user-1' } : {}),
    ...claims,
  };
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(body)).toString('base64url');
  const s = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return `Bearer ${h}.${p}.${s}`;
}
const panelFit = (issue = 'OPS-7', o: FitOpts = {}) => fit({ module: PANEL_MODULE_KEY, issue, ...o });

let app: FakeApp;

/** Jira as seen by a user: 'user-all' sees every work item, 'user-none' none. */
const ISSUES: Record<string, { summary: string; description: string }> = {
  'OPS-9': { summary: 'Update postgres to v16', description: 'keep every order' },
  'OPS-10': { summary: 'Update the table of contents on the docs page', description: '' },
};
function fakeReader(token: string): JiraReader {
  const sees = (k: string) => token === 'user-all' && (k in ISSUES || k === 'OPS-7');
  return {
    issue: async (k) => (sees(k) ? { id: '1', key: k, type: 'Story', ...(ISSUES[k] ?? { summary: 'Checkout API health endpoint answers', description: '' }) } : undefined),
    visible: async (keys) => new Set(keys.filter(sees)),
  };
}

// A stand-in for Jira REST that records what Still Done did.
const jiraCalls: { method: string; url: string; body?: unknown }[] = [];
let issueStatus = { name: 'Done', category: 'done' };
const fakeJiraFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const method = init?.method ?? 'GET';
  jiraCalls.push({ method, url, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
  if (method === 'GET' && url.endsWith('/transitions')) {
    return Response.json({ transitions: [
      { id: '11', name: 'Start', to: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } },
      { id: '31', name: 'Reopen', to: { name: 'Reopened', statusCategory: { key: 'new' } } },
      { id: '41', name: 'Done', to: { name: 'Done', statusCategory: { key: 'done' } } },
    ] });
  }
  if (method === 'GET') return Response.json({ fields: { status: { name: issueStatus.name, statusCategory: { key: issueStatus.category } } } });
  if (url.endsWith('/transitions')) {
    const id = (init!.body && JSON.parse(String(init!.body)).transition.id) as string;
    issueStatus = id === '41' ? { name: 'Done', category: 'done' } : { name: 'Reopened', category: 'new' };
  }
  return new Response(null, { status: 204 });
};

let svc: http.Server;
let base = '';
let agent: StillDoneAgent;
let contracts: ContractStore;
let reconciler: Reconciler;
let outbox: Outbox;
let consoleEnabled = true;
const acted: [string, string][] = [];
const consoled: [string, string, string, string][] = [];
const uninstalled: string[] = [];
const logs: string[] = [];
const checked: string[] = [];
const activity: string[] = [];

before(async () => {
  app = await fakeApp();
  const db = openDb();
  contracts = new ContractStore(db);
  outbox = new Outbox(db);
  const tasks = new TaskStore(db);
  const installs = new InstallationStore(db);
  reconciler = new Reconciler({
    store: contracts, confirmDelayMs: 0,
    targetsFor: async () => targetsFor(app),
    onEvent: (e) => agent.onContractEvent(e),
  });
  agent = new StillDoneAgent({ tasks, contracts, reconciler, outbox, drafter: new CatalogueDrafter(), prepare: async () => {}, facts: async () => SHOP_FACTS });
  svc = createServer({
    agent, installs, contracts, outbox, tasks,
    verify: (h) => verifyFit(h, { appId: APP, keys: async (kid) => (kid === 'k1' ? publicKey : undefined) }),
    jiraFor: (cloudId, token) => new JiraClient({ cloudId, token, fetchFn: fakeJiraFetch }),
    onUninstall: async (c) => { uninstalled.push(c); },
    log: (l) => { logs.push(l); },
    actWaitMs: 200,
    rovo: new RovoActions({ contracts, reconciler, facts: async () => SHOP_FACTS }),
    checkContract: (id) => { checked.push(id); return reconciler.check(id); },
    onActivity: (c) => { activity.push(c); },
    jiraAsUser: (_cloudId, token) => fakeReader(token),
    sandbox: {
      actions: { 'stop-app': 'Stop the app', 'upgrade-db': 'Upgrade the database' },
      get consoleEnabled() { return consoleEnabled; },
      act: async (site, a) => {
        acted.push([site, a]);
        if (a === 'upgrade-db') { await slowGate; throw new Error('upgrade failed, the old database is back'); }
        return 'Stop the app';
      },
      console: async (site, kind, input, service) => { consoled.push([site, kind, input, service]); return { ok: true, output: 'ran' }; },
    },
  });
  await new Promise<void>((r) => svc.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(svc.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => svc.close(() => r()));
  await app.close();
});

async function rpc(method: string, params: unknown, auth = fit()): Promise<any> {
  const res = await fetch(`${base}/a2a/json-rpc`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

const assign = (key = 'OPS-7', summary = 'Checkout API health endpoint answers') => ({
  message: {
    role: 'ROLE_USER', messageId: `m-${Math.random()}`,
    parts: [{ text: `You have been assigned to ${key}` }, { data: { userAccountId: 'user-1', invocationType: 'ISSUE_ASSIGNMENT', issue: { id: '10001', fields: { key, summary } } } }],
  },
});
const say = (contextId: string, text: string) => ({ message: { role: 'ROLE_USER', messageId: `m-${Math.random()}`, contextId, parts: [{ text }] } });
const textOfTask = (t: any) => t.status.message.parts.map((p: any) => p.text ?? '').join('');
const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
};

test('the agent drafts, verifies on approval, closes, and reopens the work item when it breaks', async () => {
  // 1. Jira assigns the work item; the agent answers at once and drafts in the background.
  const t1 = (await rpc('SendMessage', assign())).result.task;
  assert.equal(t1.status.state, 'TASK_STATE_WORKING');
  await agent.idle();
  const draft = (await rpc('GetTask', { id: t1.id })).result;
  assert.equal(draft.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(textOfTask(draft), /\/health/);

  // 2. The person approves; checks run against the sandbox.
  const r2 = await rpc('SendMessage', say(t1.contextId, 'approve'));
  assert.equal(r2.result.task.status.state, 'TASK_STATE_WORKING');
  await agent.idle();
  const r3 = await rpc('GetTask', { id: t1.id });
  assert.equal(r3.result.status.state, 'TASK_STATE_COMPLETED');
  assert.match(textOfTask(r3.result), /Done, with receipts/);
  const [c] = contracts.bySite(SITE);
  assert.ok(c);
  assert.equal(c.approvedBy, 'user-1');

  // 3. The scheduled trigger brings a system token: the "true now" close goes out.
  issueStatus = { name: 'In Progress', category: 'indeterminate' };
  const tick = await fetch(`${base}/atlassian/tick`, { method: 'POST', headers: { authorization: fit({ module: 'outbox-tick' }), 'x-forge-oauth-system': 'sys-token' } });
  assert.equal(tick.status, 202, 'answers at once; the drain runs in the background');
  await until(() => outbox.pending(SITE).length === 0);
  assert.deepEqual(jiraCalls.find((x) => x.method === 'POST' && x.url.endsWith('/transitions'))?.body, { transition: { id: '41' } });

  // 4. Someone breaks the app. The reconciler confirms it; the next request with a token sends the reopen.
  jiraCalls.length = 0;
  app.status.set('/health', 500);
  await reconciler.check(c.id);
  await reconciler.check(c.id);
  assert.equal(outbox.pending(SITE).length, 1);
  await rpc('GetTask', { id: t1.id }, fit());
  assert.equal(jiraCalls.length, 0, 'no token, no send');
  const res = await fetch(`${base}/a2a/json-rpc`, {
    method: 'POST', headers: { authorization: fit(), 'x-forge-oauth-system': 'sys-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: t1.id } }),
  });
  assert.equal(res.status, 200);
  await until(() => outbox.pending(SITE).length === 0);
  assert.deepEqual(jiraCalls.find((x) => x.method === 'POST' && x.url.endsWith('/transitions'))?.body, { transition: { id: '31' } }, 'prefers Reopen');
  const comment = jiraCalls.find((x) => x.url.endsWith('/comment'));
  assert.match(JSON.stringify(comment?.body), /stopped being true/);
  assert.ok(jiraCalls.every((x) => x.url.startsWith(`https://api.atlassian.com/ex/jira/${SITE}/`)));
  app.status.clear();
});

test('tasks are invisible to other sites, and A2A errors use the right codes', async () => {
  const t = (await rpc('SendMessage', assign('OPS-20', 'Upgrade Postgres to 16'))).result.task;
  await agent.idle();
  const other = await rpc('GetTask', { id: t.id }, fit({ site: OTHER_SITE }));
  assert.equal(other.error.code, -32001);
  assert.equal((await rpc('GetTask', { id: 'nope' })).error.code, -32001);
  assert.equal((await rpc('CancelTask', { id: t.id })).result.status.state, 'TASK_STATE_CANCELED');
  assert.equal((await rpc('CancelTask', { id: t.id })).error.code, -32002);
  assert.equal((await rpc('SendStreamingMessage', {})).error.code, -32004);
  assert.equal((await rpc('Bogus', {})).error.code, -32601);
  assert.equal((await rpc('SendMessage', { message: { nope: true } })).error.code, -32602);
  const bad = await fetch(`${base}/a2a/json-rpc`, { method: 'POST', headers: { authorization: fit() }, body: '{not json' });
  assert.equal((await bad.json()).error.code, -32700);
});

test('requests without a valid Forge Invocation Token are refused', async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases: [string, string | undefined][] = [
    ['no token', undefined],
    ['signed by someone else', fit({ key: stranger.privateKey })],
    ['unknown key id', fit({ kid: 'k2' })],
    ['HS256', fit({ alg: 'HS256' })],
    ['wrong audience', fit({ aud: 'ari:cloud:ecosystem::app/other' })],
    ['wrong app id', fit({ app: { id: 'ari:cloud:ecosystem::app/other', installationId: 'x' } })],
    ['expired', fit({ exp: now - 600 })],
    ['not yet valid', fit({ nbf: now + 600 })],
    ['wrong issuer', fit({ iss: 'someone' })],
  ];
  for (const [name, auth] of cases) {
    const res = await fetch(`${base}/a2a/json-rpc`, {
      method: 'POST', headers: auth ? { authorization: auth } : {},
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    });
    assert.equal(res.status, 401, name);
  }
  await assert.rejects(verifyFit(fit({ alg: 'none' }), { appId: APP, keys: async () => publicKey }), FitError);
});


test('the issue panel can only reach panel routes (audit C2)', async () => {
  const post = (path: string, body = '{}', auth = panelFit()) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: auth, 'x-forge-oauth-system': 'forged' }, body });
  for (const path of ['/atlassian/uninstall', '/atlassian/tick', '/atlassian/installed', '/a2a/json-rpc']) {
    assert.equal((await post(path)).status, 403, path);
  }
  assert.deepEqual(uninstalled, [], 'nothing was uninstalled');
  assert.ok(contracts.bySite(SITE).length >= 1, 'contracts survive');
  // And backend modules can't call panel routes.
  assert.equal((await post('/panel/issue', '{}', fit())).status, 403);
  assert.ok(logs.some((l) => l.startsWith('forbidden:')));
});

test('the project page and the issue panel each reach only their own routes', async () => {
  const post = (path: string, auth: string) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: auth, 'x-forge-oauth-user': 'u' }, body: '{"projectKey":"OPS"}' });
  const project = fit({ module: 'still-done-project', moduleType: 'jira:projectPage' });
  assert.equal((await post('/project/overview', panelFit())).status, 403, 'the panel may not read the project page');
  assert.equal((await post('/panel/issue', project)).status, 403, 'the project page may not reach panel routes');
  assert.equal((await post('/a2a/json-rpc', project)).status, 403, 'nor the agent');
  assert.equal((await post('/project/overview', fit())).status, 403, 'backend modules may not call it either');
  assert.equal((await post('/project/act', panelFit())).status, 403, 'the panel may not use the project page\'s actions');
});

test('the project page runs only the quick test\'s actions, and shows its progress', async () => {
  const project = fit({ module: 'still-done-project', moduleType: 'jira:projectPage' });
  const act = (action: string) => fetch(`${base}/project/act`, { method: 'POST', headers: { authorization: project }, body: JSON.stringify({ action }) });
  assert.equal((await act('stop-app')).status, 400, 'listed for the panel, not for the project page');
  assert.equal((await act('rm -rf /')).status, 400);
  assert.equal((await act('__proto__')).status, 400);
  assert.ok(!acted.some(([, a]) => a === 'rm -rf /'));
});

test('the panel sees the work item it is shown on, on its own site, and runs only listed actions', async () => {
  const post = (path: string, body: string, auth = panelFit()) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: auth }, body });
  const mine = await (await post('/panel/issue', '{}')).json();
  assert.equal(mine.issueKey, 'OPS-7', 'from the signed token, not the body');
  assert.ok(mine.contracts.length >= 1);
  assert.ok(mine.contracts[0].history.length >= 1, 'evidence timeline');
  assert.deepEqual(Object.keys(mine.actions), ['stop-app', 'upgrade-db']);
  // Audit M8: asking for another work item than the one shown is refused.
  assert.equal((await post('/panel/issue', JSON.stringify({ issueKey: 'SECRET-1' }))).status, 403);
  const theirs = await (await post('/panel/issue', '{}', panelFit('OPS-7', { site: OTHER_SITE }))).json();
  assert.equal(theirs.contracts.length, 0);
  assert.equal((await post('/panel/issue', '{oops')).status, 400);
  assert.equal((await post('/panel/act', JSON.stringify({ action: 'rm -rf /' }))).status, 400);
  assert.equal((await post('/panel/act', JSON.stringify({ action: '__proto__' }))).status, 400);
  // "Check now" re-checks only this site's contracts on the work item shown.
  checked.length = 0;
  const now = await (await post('/panel/check', '{}')).json();
  assert.equal(now.issueKey, 'OPS-7');
  assert.ok(checked.length >= 1 && checked.every((id) => contracts.get(id)?.siteId === SITE && contracts.get(id)?.issueKey === 'OPS-7'));
  checked.length = 0;
  await post('/panel/check', '{}', panelFit('OPS-7', { site: OTHER_SITE }));
  assert.equal(checked.length, 0, 'another site checks none of ours');
  assert.equal((await post('/panel/check', JSON.stringify({ issueKey: 'SECRET-1' }))).status, 403);
  const ok = await post('/panel/act', JSON.stringify({ action: 'stop-app' }));
  assert.equal(ok.status, 200);
  assert.deepEqual(acted, [[SITE, 'stop-app']]);
});

test('the console runs only in the caller\'s own sandbox, and only when enabled', async () => {
  const post = (body: unknown, auth: string | null = panelFit()) =>
    fetch(`${base}/panel/console`, { method: 'POST', headers: auth ? { authorization: auth } : {}, body: JSON.stringify(body) });
  assert.equal((await post({ kind: 'sql', input: 'select 1' }, null)).status, 401);
  assert.equal((await post({ kind: 'python', input: 'x' })).status, 400);
  assert.equal((await post({ kind: 'shell', input: 'id', service: 'host' })).status, 400);
  const ok = await post({ kind: 'shell', input: 'id', service: 'app', siteId: SITE }, panelFit('OPS-7', { site: OTHER_SITE }));
  assert.equal(ok.status, 200);
  assert.deepEqual(consoled, [[OTHER_SITE, 'shell', 'id', 'app']], 'the site comes from the token, never the body');
  consoleEnabled = false;
  assert.equal((await post({ kind: 'sql', input: 'select 1' })).status, 403, 'off without gVisor');
  consoleEnabled = true;
});

test('install events must match the token\'s site; uninstall forgets the site', async () => {
  const installed = (ctx: string) => fetch(`${base}/atlassian/installed`, {
    method: 'POST', headers: { authorization: fit({ module: 'installed-trigger' }) }, body: JSON.stringify({ context: ctx, id: 'i-1' }),
  });
  assert.equal((await installed(`ari:cloud:jira::site/${OTHER_SITE}`)).status, 400);
  assert.equal((await installed(`ari:cloud:jira::site/${SITE}`)).status, 200);
  const tickNoToken = await fetch(`${base}/atlassian/tick`, { method: 'POST', headers: { authorization: fit({ module: 'outbox-tick' }) } });
  assert.equal(tickNoToken.status, 400);
  activity.length = 0;
  const un = await fetch(`${base}/atlassian/uninstall`, { method: 'POST', headers: { authorization: fit({ module: 'uninstall-trigger' }) }, body: '{}' });
  assert.equal(un.status, 200);
  assert.deepEqual(uninstalled, [SITE]);
  assert.deepEqual(activity, [], 'an uninstall does not wake the sandbox it is about to remove');
  assert.equal(contracts.bySite(SITE).length, 0);
  assert.equal(outbox.pending(SITE).length, 0);
});

test('a slow sandbox action answers 202 at once, and the panel sees it run and end (Forge allows 25 s)', async () => {
  const post = (path: string, body: string) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: panelFit() }, body });
  const started = await post('/panel/act', JSON.stringify({ action: 'upgrade-db' }));
  assert.equal(started.status, 202);
  assert.deepEqual(await started.json(), { ok: true, started: true, action: 'upgrade-db' });
  const during = await (await post('/panel/issue', '{}')).json();
  assert.equal(during.running.action, 'upgrade-db');
  assert.equal((await post('/panel/act', JSON.stringify({ action: 'stop-app' }))).status, 409, 'one action at a time per site');
  openSlowGate();
  await new Promise((r) => setTimeout(r, 20));
  const afterwards = await (await post('/panel/issue', '{}')).json();
  assert.equal(afterwards.running, null);
  assert.equal(afterwards.lastAction.action, 'upgrade-db');
  assert.equal(afterwards.lastAction.ok, false);
  assert.match(afterwards.lastAction.message, /old database is back/);
});

test('"Ask Still Done": each Rovo action reaches only its own route, and nothing else reaches them', async () => {
  const call = (path: string, auth: string, body: unknown = { issueKey: 'OPS-9' }, user = 'user-all') =>
    fetch(`${base}${path}`, { method: 'POST', headers: { authorization: auth, 'x-forge-oauth-user': user }, body: JSON.stringify(body) });
  const action = (key: string) => fit({ module: key, moduleType: 'core:action', principal: 'user-1' });
  assert.equal((await call('/rovo/propose', action('propose-checks'))).status, 200);
  assert.equal((await call('/rovo/explain', action('propose-checks'))).status, 403, 'an action may not call another action\'s route');
  assert.equal((await call('/rovo/propose', fit())).status, 403, 'the agent connector may not call Rovo routes');
  assert.equal((await call('/rovo/propose', panelFit())).status, 403, 'the issue panel may not call Rovo routes');
  assert.equal((await call('/rovo/propose', action('made-up'))).status, 403);
  assert.equal((await fetch(`${base}/panel/issue`, { method: 'POST', headers: { authorization: action('propose-checks') }, body: '{}' })).status, 403, 'a Rovo action may not call panel routes');
  const noUser = await fetch(`${base}/rovo/propose`, { method: 'POST', headers: { authorization: action('propose-checks') }, body: '{}' });
  assert.equal(noUser.status, 400, 'reads Jira only as the asking user');
  assert.ok(logs.some((l) => /first call: \/rovo\/propose core:action:propose-checks principal=yes systemToken=no userToken=yes/.test(l)));
});

test('"Ask Still Done" proposes only catalogue checks, from the work item plus what the person said', async () => {
  const action = fit({ module: 'propose-checks', moduleType: 'core:action', principal: 'user-1' });
  const ask = async (body: unknown, user = 'user-all') => (await fetch(`${base}/rovo/propose`, {
    method: 'POST', headers: { authorization: action, 'x-forge-oauth-user': user }, body: JSON.stringify(body) })).json();
  const r = await ask({ issueKey: 'ops-9', request: 'we must not lose any orders' });
  assert.equal(r.issueKey, 'OPS-9');
  assert.deepEqual(r.proposal.map((x: { check: string }) => x.check), ['Postgres runs version 16', 'Table orders has rows']);
  assert.match(r.howToApprove, /Assign OPS-9 to Still Done/);
  const asked = await ask({ issueKey: 'OPS-9', request: "also the health endpoint, but don't check the orders table" });
  assert.deepEqual(asked.proposal.map((x: { check: string }) => x.check), ['Postgres runs version 16', 'App answers /health with 200']);
  const toc = await ask({ issueKey: 'OPS-10' });
  assert.deepEqual(toc.proposal, [], 'no check is invented for a docs page');
  assert.ok(toc.canCheck.some((l: string) => /sign off/.test(l)));
  const hidden = await ask({ issueKey: 'OPS-9' }, 'user-none');
  assert.match(hidden.answer, /can't find OPS-9, or you don't have access/);
  assert.equal(hidden.proposal, undefined, 'nothing about a work item the user can\'t see');
  const bad = await ask({ issueKey: 'OPS-9; DROP' });
  assert.match(bad.answer, /not a work item key/);
});

test('"Ask Still Done" explains, re-checks and lists broken outcomes only for work items the user can see', async () => {
  const call = async (path: string, key: string, body: unknown, user = 'user-all') => (await fetch(`${base}${path}`, {
    method: 'POST', headers: { authorization: fit({ module: key, moduleType: 'core:action', principal: 'user-1' }), 'x-forge-oauth-user': user }, body: JSON.stringify(body) })).json();
  // A contract of its own: a sign-off that holds, so the test needs no network.
  contracts.save({ id: 'rovo-c1', siteId: SITE, issueKey: 'OPS-7', outcome: 'Team agrees on the rota', type: 'attested',
    checks: [{ id: 'sign-off', title: 'A person confirms the outcome', kind: 'attestation', validForDays: 30, signedBy: 'user-1', signedAt: new Date().toISOString() }],
    intervalSec: 3600, version: 1, createdAt: new Date().toISOString() });
  contracts.supersede(contracts.get('rovo-c1')!);
  const e = await call('/rovo/explain', 'explain-outcome', { issueKey: 'OPS-7' });
  assert.equal(e.issueKey, 'OPS-7');
  assert.equal(e.outcome, 'Team agrees on the rota');
  assert.ok(e.outcome && Array.isArray(e.checks) && e.checks.length >= 1);
  const none = await call('/rovo/explain', 'explain-outcome', { issueKey: 'OPS-9' });
  assert.match(none.answer, /no outcome contract/);
  const c = await call('/rovo/check', 'check-now', { issueKey: 'OPS-7' });
  assert.equal(c.checkedNow, true);
  assert.equal(c.state, 'holds');
  assert.equal(c.checks[0].result, 'pass');
  const mine = await call('/rovo/broken', 'list-broken', {});
  const theirs = await call('/rovo/broken', 'list-broken', {}, 'user-none');
  assert.ok(Array.isArray(mine.items) && Array.isArray(theirs.items));
  assert.equal(theirs.items.length, 0, 'a user sees no broken outcomes on work items they can\'t see');
});

test('a change queued between requests goes out at once while the site\'s system token is still good', async () => {
  const db = openDb();
  const box = new Outbox(db);
  const tokens = new SystemTokens();
  const sent: string[] = [];
  const s2 = createServer({
    agent, installs: new InstallationStore(db), contracts: new ContractStore(db), outbox: box, tasks: new TaskStore(db),
    verify: async () => { throw new FitError('unused'); },
    jiraFor: (cloudId, token) => new JiraClient({ cloudId, token, fetchFn: async (u, i) => { sent.push(`${token} ${String(u)}`); return fakeJiraFetch(u, i); } }),
    tokens, log: () => {},
  });
  // No token yet: the change waits for a request that brings one.
  box.add(SITE, 'OPS-9', 'comment', 'first');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sent.length, 0);
  assert.equal(box.pending(SITE).length, 1);
  // With a token in hand (from an earlier request), the next change sends both at once.
  tokens.put(SITE, 'sys-cached');
  box.add(SITE, 'OPS-9', 'comment', 'second');
  await until(() => box.pending(SITE).length === 0);
  assert.ok(sent.length > 0 && sent.every((x) => x.startsWith('sys-cached ')));
  // Other sites' changes don't use this site's token.
  box.add('other-site', 'OPS-1', 'comment', 'x');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(box.pending('other-site').length, 1);
  s2.close();
});

test('the privacy, terms and support pages are public; nothing else is', async () => {
  for (const p of ['/privacy', '/terms', '/support']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await r.text(), /Still Done/);
  }
  assert.match(await (await fetch(`${base}/privacy`)).text(), /deleted within minutes/);
  assert.equal((await fetch(`${base}/privacy/../panel/issue`)).status, 404);
});

test('backend routes take calls only from the module that owns them; the panel needs the work item in its token', async () => {
  const call = (path: string, module: string) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: fit({ module }) }, body: '{}' });
  assert.equal((await call('/atlassian/uninstall', 'outbox-tick')).status, 403, 'the tick cannot uninstall');
  assert.equal((await call('/atlassian/installed', 'still-done-agent')).status, 403);
  assert.equal((await call('/atlassian/tick', 'installed-trigger')).status, 403);
  assert.equal((await call('/a2a/json-rpc', 'outbox-tick')).status, 403);
  // A panel token without a work item can't name one in the body.
  const noIssue = fit({ module: PANEL_MODULE_KEY });
  assert.equal((await fetch(`${base}/panel/issue`, { method: 'POST', headers: { authorization: noIssue }, body: JSON.stringify({ issueKey: 'OPS-7' }) })).status, 400);
});
