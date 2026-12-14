// The remote service end to end, in one process: a signed Forge Invocation
// Token, Jira's A2A calls, the agent's draft → approve → verify flow, a break
// in the "sandbox", and the outbox reopening the work item through Jira REST.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { StillDoneAgent } from '../../src/agent/agent.js';
import { TemplateDrafter } from '../../src/agent/drafter.js';
import { TaskStore } from '../../src/a2a/tasks.js';
import { verifyFit, FitError, type FitClaims } from '../../src/auth/fit.js';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import { JiraClient } from '../../src/jira/client.js';
import { Outbox } from '../../src/jira/outbox.js';
import { createServer } from '../../src/server.js';
import { InstallationStore } from '../../src/tenants.js';

const APP = 'ari:cloud:ecosystem::app/11111111-2222-3333-4444-555555555555';
const SITE = 'aaaaaaaa-0000-0000-0000-000000000001';
const OTHER_SITE = 'bbbbbbbb-0000-0000-0000-000000000002';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });

function fit(over: Partial<FitClaims> & { site?: string; alg?: string; key?: KeyObject; kid?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const { site = SITE, alg = 'RS256', key = privateKey, kid = 'k1', ...claims } = over;
  const body: FitClaims = {
    iss: 'forge/invocation-token', aud: APP, exp: now + 300, nbf: now - 5,
    app: { id: APP, installationId: `ari:cloud:ecosystem::installation/${site}` },
    context: { cloudId: site }, principal: 'user-1', ...claims,
  };
  const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(body)).toString('base64url');
  const s = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url');
  return `Bearer ${h}.${p}.${s}`;
}

// A stand-in for the site's sandbox app, whose health we can flip.
let appStatus = 200;
let appServer: http.Server;
let appBase = '';

// A stand-in for Jira REST that records what Still Done did.
const jiraCalls: { method: string; url: string; body?: unknown }[] = [];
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
  return new Response(null, { status: 204 });
};

let svc: http.Server;
let base = '';
let agent: StillDoneAgent;
let contracts: ContractStore;
let reconciler: Reconciler;
let outbox: Outbox;
const installed: string[] = [];
const acted: [string, string][] = [];
const consoled: [string, string, string, string][] = [];

before(async () => {
  appServer = http.createServer((_q, r) => { r.writeHead(appStatus).end('status'); });
  await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', r));
  appBase = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

  contracts = new ContractStore();
  outbox = new Outbox();
  const installs = new InstallationStore();
  reconciler = new Reconciler({
    store: contracts,
    targetsFor: () => ({ httpBase: () => appBase, pgConfig: () => ({}), container: () => 'none' }),
    onEvent: (e) => agent.onContractEvent(e),
    confirmDelayMs: 1,
    sleep: async () => {},
  });
  agent = new StillDoneAgent({ tasks: new TaskStore(), contracts, reconciler, outbox, drafter: new TemplateDrafter() });
  svc = createServer({
    agent, installs, contracts, outbox,
    verify: (h) => verifyFit(h, { appId: APP, keys: async (kid) => (kid === 'k1' ? publicKey : undefined) }),
    jiraFor: (cloudId, token) => new JiraClient({ cloudId, token, fetchFn: fakeJiraFetch }),
    onInstall: (c) => { installed.push(c); },
    sandbox: {
      actions: { 'stop-app': 'Stop the app' },
      act: async (site, a) => { acted.push([site, a]); return 'Stop the app'; },
      console: async (site, kind, input, service) => { consoled.push([site, kind, input, service]); return { ok: true, output: 'ran' }; },
    },
  });
  await new Promise<void>((r) => svc.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(svc.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((r) => svc.close(() => r()));
  await new Promise<void>((r) => appServer.close(() => r()));
});

async function rpc(method: string, params: unknown, auth = fit()): Promise<any> {
  const res = await fetch(`${base}/a2a/json-rpc`, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

const assign = (contextId?: string) => ({
  message: {
    role: 'ROLE_USER', messageId: `m-${Math.random()}`, ...(contextId ? { contextId } : {}),
    parts: [{ data: { invocationType: 'ISSUE_ASSIGNMENT', issue: { id: '10001', fields: { key: 'OPS-7', summary: 'Checkout API health endpoint answers', description: 'GET /health must return 200' } } } }],
  },
});
const say = (contextId: string, text: string) => ({ message: { role: 'ROLE_USER', messageId: `m-${Math.random()}`, contextId, parts: [{ text }] } });
const textOfTask = (t: any) => t.status.message.parts.map((p: any) => p.text ?? '').join('');

test('the agent drafts a contract, verifies it on approval, and reopens the work item when it breaks', async () => {
  // 1. Jira assigns the work item; the agent asks for approval of a draft.
  const r1 = await rpc('SendMessage', assign());
  const t1 = r1.result.task;
  assert.equal(t1.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(textOfTask(t1), /\/health/);
  assert.match(textOfTask(t1), /approve/i);
  assert.deepEqual(installed, [SITE], 'first valid call registers the site');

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

  // 3. Someone breaks the app. The reconciler notices; nothing reaches Jira until the tick.
  appStatus = 500;
  await reconciler.check(c);
  assert.equal(outbox.pending(SITE).length, 1);
  assert.equal(jiraCalls.length, 0);

  // 4. Forge's scheduled trigger calls /atlassian/tick with a fresh system token.
  const tick = await fetch(`${base}/atlassian/tick`, { method: 'POST', headers: { authorization: fit(), 'x-forge-oauth-system': 'sys-token' } });
  assert.deepEqual(await tick.json(), { sent: 1, failed: 0 });
  const transition = jiraCalls.find((x) => x.method === 'POST' && x.url.endsWith('/transitions'));
  assert.deepEqual(transition?.body, { transition: { id: '31' } }, 'prefers the Reopen transition');
  const comment = jiraCalls.find((x) => x.url.endsWith('/comment'));
  assert.match(JSON.stringify(comment?.body), /stopped being true/);
  assert.match(JSON.stringify(comment?.body), /FAIL/);
  assert.ok(jiraCalls.every((x) => x.url.startsWith(`https://api.atlassian.com/ex/jira/${SITE}/`)));

  // 5. It recovers; the work item closes again with evidence.
  appStatus = 200;
  jiraCalls.length = 0;
  await reconciler.check(c);
  const tick2 = await fetch(`${base}/atlassian/tick`, { method: 'POST', headers: { authorization: fit(), 'x-forge-oauth-system': 'sys-token' } });
  assert.deepEqual(await tick2.json(), { sent: 1, failed: 0 });
  assert.deepEqual(jiraCalls.find((x) => x.method === 'POST' && x.url.endsWith('/transitions'))?.body, { transition: { id: '41' } });
});

test('a reply that is not approval redrafts; a decline ends the task', async () => {
  const t = (await rpc('SendMessage', assign())).result.task;
  const r = (await rpc('SendMessage', say(t.contextId, 'also the table orders must have rows'))).result.task;
  assert.equal(r.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.match(textOfTask(r), /orders/);
  const d = (await rpc('SendMessage', say(t.contextId, 'no thanks'))).result.task;
  assert.equal(d.status.state, 'TASK_STATE_REJECTED');
  // A message after a terminal task starts a new task in the same context.
  const again = (await rpc('SendMessage', say(t.contextId, 'try again please'))).result.task;
  assert.equal(again.contextId, t.contextId);
  assert.notEqual(again.id, t.id);
  assert.equal(again.status.state, 'TASK_STATE_INPUT_REQUIRED');
});

test('tasks are invisible to other sites, and A2A errors use the right codes', async () => {
  const t = (await rpc('SendMessage', assign())).result.task;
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

test('the issue panel sees only its own site, and can only run listed actions', async () => {
  const post = (path: string, body: string, auth = fit()) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: auth }, body });
  const mine = await (await post('/panel/issue', JSON.stringify({ issueKey: 'OPS-7' }))).json();
  assert.ok(mine.contracts.length >= 1);
  assert.ok(mine.contracts[0].history.length >= 1, 'evidence timeline');
  assert.deepEqual(Object.keys(mine.actions), ['stop-app']);
  const theirs = await (await post('/panel/issue', JSON.stringify({ issueKey: 'OPS-7' }), fit({ site: OTHER_SITE }))).json();
  assert.equal(theirs.contracts.length, 0);
  assert.equal((await post('/panel/issue', JSON.stringify({ issueKey: "x'; drop" }))).status, 400);
  assert.equal((await post('/panel/issue', '{oops')).status, 400);
  assert.equal((await post('/panel/act', JSON.stringify({ action: 'rm -rf /' }))).status, 400);
  assert.equal((await post('/panel/act', JSON.stringify({ action: '__proto__' }))).status, 400);
  const ok = await post('/panel/act', JSON.stringify({ action: 'stop-app' }));
  assert.equal(ok.status, 200);
  assert.deepEqual(acted, [[SITE, 'stop-app']]);
});

test('install events must match the token\'s site; uninstall stops checking', async () => {
  const mismatch = await fetch(`${base}/atlassian/installed`, {
    method: 'POST', headers: { authorization: fit() },
    body: JSON.stringify({ context: `ari:cloud:jira::site/${OTHER_SITE}`, id: 'i-1' }),
  });
  assert.equal(mismatch.status, 400);
  const okRes = await fetch(`${base}/atlassian/installed`, {
    method: 'POST', headers: { authorization: fit() },
    body: JSON.stringify({ context: `ari:cloud:jira::site/${SITE}`, id: 'i-1' }),
  });
  assert.equal(okRes.status, 200);
  assert.ok(contracts.bySite(SITE).length >= 1);
  const un = await fetch(`${base}/atlassian/uninstall`, { method: 'POST', headers: { authorization: fit() }, body: '{}' });
  assert.equal(un.status, 200);
  assert.equal(contracts.due(new Date(Date.now() + 86_400_000)).filter((c) => c.siteId === SITE).length, 0);
  const tickNoToken = await fetch(`${base}/atlassian/tick`, { method: 'POST', headers: { authorization: fit() } });
  assert.equal(tickNoToken.status, 400);
});

test('the console runs only in the caller\'s own sandbox and checks its input', async () => {
  const post = (body: unknown, auth: string | null = fit()) =>
    fetch(`${base}/panel/console`, { method: 'POST', headers: auth ? { authorization: auth } : {}, body: JSON.stringify(body) });
  assert.equal((await post({ kind: 'sql', input: 'select 1' }, null)).status, 401);
  assert.equal((await post({ kind: 'python', input: 'x' })).status, 400);
  assert.equal((await post({ kind: 'shell', input: 'id', service: 'host' })).status, 400);
  assert.equal((await post({ kind: 'sql' })).status, 400);
  const ok = await post({ kind: 'shell', input: 'id', service: 'app' }, fit({ site: OTHER_SITE }));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, output: 'ran' });
  // The site comes from the signed token, never from the request body.
  const spoof = await post({ kind: 'sql', input: 'select 1', siteId: SITE }, fit({ site: OTHER_SITE }));
  assert.equal(spoof.status, 200);
  assert.deepEqual(consoled, [[OTHER_SITE, 'shell', 'id', 'app'], [OTHER_SITE, 'sql', 'select 1', 'db']]);
});
