import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StillDoneAgent } from '../../src/agent/agent.js';
import { TemplateDrafter } from '../../src/agent/drafter.js';
import { TaskStore } from '../../src/a2a/tasks.js';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import { Outbox } from '../../src/jira/outbox.js';

test('a contract that is not true yet stays quiet, then closes the work item once it holds', async (t) => {
  let status = 503;
  const app = http.createServer((_q, r) => { r.writeHead(status).end(); });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => app.close(() => r())));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  const contracts = new ContractStore();
  const outbox = new Outbox();
  let agent: StillDoneAgent;
  const reconciler = new Reconciler({
    store: contracts, confirmDelayMs: 1, sleep: async () => {},
    targetsFor: () => ({ httpBase: () => base, pgConfig: () => ({}), container: () => 'none' }),
    onEvent: (e) => agent.onContractEvent(e),
  });
  agent = new StillDoneAgent({ tasks: new TaskStore(), contracts, reconciler, outbox, drafter: new TemplateDrafter() });
  const who = { siteId: 's1', userAccountId: 'u1' };

  const d = await agent.sendMessage({ role: 'ROLE_USER', messageId: 'a', parts: [{ data: { issue: { id: '1', fields: { key: 'OPS-9', summary: 'Checkout API health endpoint answers' } } } }] }, who);
  await agent.sendMessage({ role: 'ROLE_USER', messageId: 'b', contextId: d.contextId, parts: [{ text: 'approve' }] }, who);
  await agent.idle();
  const msg = agent.getTask(d.id, who)!.status.message.parts.map((p) => ('text' in p ? p.text : '')).join('');
  assert.match(msg, /Not true yet/);
  assert.equal(outbox.pending('s1').length, 0, 'no reopen for something that never held');

  const [c] = contracts.bySite('s1');
  await reconciler.check(c!);
  assert.equal(outbox.pending('s1').length, 0);

  status = 200;
  await reconciler.check(c!);
  const [item] = outbox.pending('s1');
  assert.equal(item?.op.kind, 'close');
  assert.match(item!.op.text, /true now/);

  // From here on it behaves like any held contract.
  outbox.done(item!.id);
  status = 500;
  await reconciler.check(c!);
  assert.equal(outbox.pending('s1')[0]?.op.kind, 'reopen');
});
