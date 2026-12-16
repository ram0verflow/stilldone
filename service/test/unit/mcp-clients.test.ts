// Still Done's MCP endpoint works with any MCP client, not just one coding
// agent: here the official MCP TypeScript SDK client (the one Gemini CLI and
// many IDE agents build on) talks to the real /mcp route over HTTP, plus the
// quirks other clients have (batches, asking for resources and prompts).
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StillDoneAgent } from '../../src/agent/agent.js';
import { CatalogueDrafter } from '../../src/agent/drafter.js';
import { TaskStore } from '../../src/a2a/tasks.js';
import { FitError } from '../../src/auth/fit.js';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import type { Contract } from '../../src/contract/types.js';
import { openDb } from '../../src/db.js';
import { Outbox } from '../../src/jira/outbox.js';
import { McpBridge } from '../../src/mcp/bridge.js';
import { createServer } from '../../src/server.js';
import { InstallationStore } from '../../src/tenants.js';
import { fakeApp, SHOP_FACTS, targetsFor, type FakeApp } from '../helpers.js';

let app: FakeApp;
let base = '';
let mcp: McpBridge;
let close: () => Promise<void>;

before(async () => {
  app = await fakeApp();
  const db = openDb();
  const contracts = new ContractStore(db);
  const outbox = new Outbox(db);
  const tasks = new TaskStore(db);
  const reconciler = new Reconciler({ store: contracts, confirmDelayMs: 0, targetsFor: async () => targetsFor(app), onEvent: () => {} });
  const c: Contract = {
    id: 'c1', siteId: 'site-1', issueKey: 'MOBL-77', outcome: 'Storefront answers', type: 'verified', role: 'qa',
    checks: [{ id: 'http-health', title: 'App answers /health with 200', kind: 'http', target: 'app', path: '/health', expectStatus: 200 }],
    intervalSec: 60, version: 1, createdAt: new Date().toISOString(),
  };
  contracts.save(c);
  app.status.set('/health', 503);
  await reconciler.check('c1'); await reconciler.check('c1');
  mcp = new McpBridge({ contracts, checkContract: (id) => reconciler.check(id), facts: async () => SHOP_FACTS });
  const agent = new StillDoneAgent({ tasks, contracts, reconciler, outbox, drafter: new CatalogueDrafter(), prepare: async () => {}, facts: async () => SHOP_FACTS });
  const svc = createServer({
    agent, installs: new InstallationStore(db), contracts, outbox, tasks, mcp,
    verify: async () => { throw new FitError('unused'); }, log: () => {},
  });
  await new Promise<void>((r) => svc.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(svc.address() as AddressInfo).port}`;
  close = () => new Promise<void>((r) => { svc.closeAllConnections?.(); svc.close(() => r()); });
});
after(async () => { await close(); await app.close(); });

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

test('the official MCP SDK client connects, pairs, repairs and disconnects over HTTP', async () => {
  const client = new Client({ name: 'any-coding-agent', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.name, 'still-done');
  assert.match(client.getInstructions() ?? '', /Start with pair/);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ['pair', 'list_broken', 'get_evidence', 'recheck']) assert.ok(names.includes(n), n);

  const code = /Pairing code: (\S+)/.exec(text(await client.callTool({ name: 'pair', arguments: {} })))![1]!;
  assert.deepEqual(mcp.approve(code, 'site-1'), { ok: true });
  const broken = JSON.parse(text(await client.callTool({ name: 'list_broken', arguments: {} }))) as { items: { issueKey: string }[] };
  assert.equal(broken.items[0]!.issueKey, 'MOBL-77');
  app.status.set('/health', 200);
  const fixed = JSON.parse(text(await client.callTool({ name: 'recheck', arguments: { issueKey: 'MOBL-77' } }))) as { holds: boolean };
  assert.equal(fixed.holds, true);
  assert.equal(mcp.pairedOn('site-1'), 1);
  await transport.terminateSession();
  await client.close();
  assert.equal(mcp.pairedOn('site-1'), 0, 'closing the client ends its session');
});

test('quirks other clients have: newest protocol, batches, resources and prompts', async () => {
  const post = async (body: unknown, sid?: string) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(sid ? { 'mcp-session-id': sid } : {}) } });
    return { status: res.status, sid: res.headers.get('mcp-session-id') ?? undefined, json: res.status === 202 ? undefined : await res.json() };
  };
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
  assert.equal((init.json as { result: { protocolVersion: string } }).result.protocolVersion, '2025-11-25');
  const old = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal((old.json as { result: { protocolVersion: string } }).result.protocolVersion, '2025-11-25', 'an unknown version gets the newest');
  const sid = init.sid!;
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid)).status, 202);
  const batch = await post([
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'resources/list' },
    { jsonrpc: '2.0', id: 4, method: 'prompts/list' },
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} },
  ], sid);
  const answers = batch.json as { id: number; result: Record<string, unknown[]> }[];
  assert.deepEqual(answers.map((a) => a.id), [2, 3, 4]);
  assert.ok(answers[0]!.result.tools!.length > 3);
  assert.deepEqual(answers[1]!.result.resources, []);
  assert.deepEqual(answers[2]!.result.prompts, []);
  assert.equal((await post([{ jsonrpc: '2.0', id: 5, method: 'initialize', params: {} }], sid)).status, 400);
  const get = await fetch(`${base}/mcp`, { headers: { 'mcp-session-id': sid } });
  assert.equal(get.status, 405, 'no server-sent stream: clients fall back to plain responses');
});
