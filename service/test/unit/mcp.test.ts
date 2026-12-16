// Still Done's MCP server for coding agents: no keys, a pairing code a
// person enters in Jira, tools only after pairing, and only Still Done's own
// checks close a work item again.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Reconciler, type ReconcileEvent } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import type { Contract } from '../../src/contract/types.js';
import { openDb } from '../../src/db.js';
import { McpBridge, MCP_LIMITS } from '../../src/mcp/bridge.js';
import { fakeApp, SHOP_FACTS, targetsFor, type FakeApp } from '../helpers.js';

let app: FakeApp;
before(async () => { app = await fakeApp(); });
after(() => app.close());

function setup() {
  let now = Date.parse('2026-12-16T10:00:00Z');
  const contracts = new ContractStore(openDb());
  const events: ReconcileEvent[] = [];
  const reconciler = new Reconciler({ store: contracts, clock: () => new Date(now), confirmDelayMs: 0, targetsFor: async () => targetsFor(app), onEvent: (e) => events.push(e) });
  const ran: string[] = [];
  const comments: { siteId: string; issueKey: string; text: string }[] = [];
  const mcp = new McpBridge({
    contracts, checkContract: (id) => reconciler.check(id), facts: async () => SHOP_FACTS, now: () => now, auditDelayMs: 60_000,
    comment: (siteId, issueKey, text) => comments.push({ siteId, issueKey, text }),
    sandbox: { actions: { 'start-app': 'Start the app' }, consoleEnabled: true, act: async (_s, a) => { ran.push(a); return 'ok'; }, console: async (_s, k, i) => ({ ok: true, output: `${k}:${i}` }) },
  });
  const c: Contract = {
    id: 'c1', siteId: 'site-1', issueKey: 'MOBL-77', outcome: 'Storefront answers', type: 'verified', role: 'qa',
    checks: [{ id: 'http-health', title: 'App answers /health with 200', kind: 'http', target: 'app', path: '/health', expectStatus: 200 }],
    intervalSec: 60, version: 1, createdAt: new Date(now).toISOString(),
  };
  contracts.save(c);
  let sid: string | undefined;
  let n = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}, session = sid) => {
    const r = await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }), session);
    return r;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const body = r.body as { result: { content: { text: string }[]; isError?: boolean } };
    return { text: body.result.content[0]!.text, isError: !!body.result.isError };
  };
  return {
    mcp, contracts, reconciler, events, ran, rpc, tool, comments, advance: (ms: number) => { now += ms; },
    connect: async () => { const r = await rpc('initialize', { protocolVersion: '2025-06-18' }, undefined); sid = r.headers['mcp-session-id']; return r; },
  };
}

const toolNames = (r: { body?: unknown }) => (r.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);

test('every tool is listed from the start, but nothing works until a person enters the code', async () => {
  const s = setup();
  const init = await s.connect();
  assert.equal(init.status, 200);
  assert.ok(init.headers['mcp-session-id']);
  // Listed before pairing: clients read the list once and never again.
  const before = toolNames(await s.rpc('tools/list'));
  assert.equal(before[0], 'pair');
  assert.ok(before.includes('list_broken') && before.includes('recheck'));
  const denied = await s.tool('list_broken');
  assert.ok(denied.isError);
  assert.match(denied.text, /Not paired/);

  const p = await s.tool('pair');
  const code = /Pairing code: ([A-Z0-9]{3}-[A-Z0-9]{3})/.exec(p.text)![1]!;
  assert.doesNotMatch(code, /[01OIL]/);
  assert.deepEqual(s.mcp.approve('ZZZ-ZZZ', 'site-1'), { ok: false, error: 'That code is unknown or expired. Ask the coding agent for a new one.' });
  assert.deepEqual(s.mcp.approve(code.toLowerCase(), 'site-1', 'acct-1'), { ok: true });
  // A code works once.
  assert.equal(s.mcp.approve(code, 'site-1').ok, false);
  assert.ok(toolNames(await s.rpc('tools/list')).includes('recheck'));
  assert.equal(s.mcp.pairedOn('site-1'), 1);
});

test('unknown sessions, expired codes and idle sessions are refused', async () => {
  const s = setup();
  assert.equal((await s.rpc('tools/list', {}, 'nope')).status, 404);
  await s.connect();
  const code = /Pairing code: (\S+)/.exec((await s.tool('pair')).text)![1]!;
  s.advance(MCP_LIMITS.codeMs + 1000);
  assert.equal(s.mcp.approve(code, 'site-1').ok, false);
  s.advance(MCP_LIMITS.unpairedMs);
  assert.equal((await s.rpc('tools/list')).status, 404);
});

test('the repair loop: list, evidence, fix in the sandbox, recheck closes it again', async () => {
  const s = setup();
  await s.connect();
  const code = /Pairing code: (\S+)/.exec((await s.tool('pair')).text)![1]!;
  s.mcp.approve(code, 'site-1');

  app.status.set('/health', 200);
  await s.reconciler.check('c1');
  app.status.set('/health', 503);
  await s.reconciler.check('c1');
  await s.reconciler.check('c1');
  assert.equal(s.contracts.status('c1')!.state, 'broken');

  const broken = JSON.parse((await s.tool('list_broken')).text) as { items: { issueKey: string; watchedBy: string; failing: { observed: string }[] }[] };
  assert.equal(broken.items[0]!.issueKey, 'MOBL-77');
  assert.equal(broken.items[0]!.watchedBy, 'Still Done · QA');
  assert.match(broken.items[0]!.failing[0]!.observed, /503/);

  const ev = JSON.parse((await s.tool('get_evidence', { issueKey: 'mobl-77' })).text) as { checks: { ok: boolean }[] };
  assert.equal(ev.checks[0]!.ok, false);

  assert.equal((await s.tool('sandbox_action', { action: 'start-app' })).text, 'ok');
  assert.deepEqual(s.ran, ['start-app']);
  assert.ok((await s.tool('sandbox_action', { action: 'rm -rf' })).isError);
  assert.equal((await s.tool('run_sql', { sql: 'select 1' })).text, 'sql:select 1');

  // Saying it's fixed changes nothing; only the check does.
  const still = JSON.parse((await s.tool('recheck', { issueKey: 'MOBL-77' })).text) as { holds: boolean };
  assert.equal(still.holds, false);
  app.status.set('/health', 200);
  const fixed = JSON.parse((await s.tool('recheck', { issueKey: 'MOBL-77' })).text) as { holds: boolean; next: string };
  assert.equal(fixed.holds, true);
  assert.match(fixed.next, /Still Done · QA is closing MOBL-77/);
  assert.ok(s.events.some((e) => e.type === 'restored'));

  // The audit trail: what the agent changed lands on the work item it was fixing, even once it holds again.
  assert.equal(s.mcp.flushAudit('site-1'), 1);
  assert.equal(s.comments.length, 1);
  assert.equal(s.comments[0]!.issueKey, 'MOBL-77');
  assert.match(s.comments[0]!.text, /^Still Done: While this was open, a coding agent/);
  assert.match(s.comments[0]!.text, /ran the action: Start the app \(start-app\)/);
  assert.match(s.comments[0]!.text, /ran SQL: select 1/);
  assert.doesNotMatch(s.comments[0]!.text, /rm -rf/);
  assert.equal(s.mcp.flushAudit('site-1'), 0);
});

test('another site\'s work items are out of reach', async () => {
  const s = setup();
  await s.connect();
  const code = /Pairing code: (\S+)/.exec((await s.tool('pair')).text)![1]!;
  s.mcp.approve(code, 'site-2');
  const r = await s.tool('get_evidence', { issueKey: 'MOBL-77' });
  assert.ok(r.isError);
  assert.match(r.text, /no outcome contract on this site/);
  assert.equal(s.mcp.unpairSite('site-2'), 1);
  assert.equal((await s.rpc('tools/list')).status, 404);
});

test('a site that keeps entering wrong codes has to wait', async () => {
  const s = setup();
  await s.connect();
  const code = /Pairing code: (\S+)/.exec((await s.tool('pair')).text)![1]!;
  for (let k = 0; k < MCP_LIMITS.failedPairs; k++) assert.equal(s.mcp.approve(`ZZZ-ZZ${k}`, 'site-1').ok, false);
  const blocked = s.mcp.approve(code, 'site-1');
  assert.equal(blocked.ok, false);
  assert.match((blocked as { error: string }).error, /Too many wrong codes/);
  // Another site is not affected, and the wait ends.
  s.advance(MCP_LIMITS.failedWindowMs + 1000);
  const code2 = /Pairing code: (\S+)/.exec((await s.tool('pair')).text)![1]!;
  assert.equal(s.mcp.approve(code2, 'site-1').ok, true);
});
