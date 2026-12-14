import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StillDoneAgent } from '../../src/agent/agent.js';
import { TemplateDrafter } from '../../src/agent/drafter.js';
import { TaskStore } from '../../src/a2a/tasks.js';
import { Reconciler } from '../../src/contract/reconciler.js';
import { ContractStore } from '../../src/contract/store.js';
import { Outbox } from '../../src/jira/outbox.js';

test('approving an attested contract is the sign-off, and its expiry reopens the work item', async () => {
  let now = Date.parse('2026-12-14T10:00:00Z');
  const clock = () => new Date(now);
  const contracts = new ContractStore();
  const outbox = new Outbox();
  let agent: StillDoneAgent;
  const reconciler = new Reconciler({
    store: contracts, clock, confirmDelayMs: 1, sleep: async () => {},
    targetsFor: () => ({ httpBase: () => 'http://127.0.0.1:1', pgConfig: () => ({}), container: () => 'none' }),
    onEvent: (e) => agent.onContractEvent(e),
  });
  agent = new StillDoneAgent({ tasks: new TaskStore(), contracts, reconciler, outbox, drafter: new TemplateDrafter(), clock });
  const who = { siteId: 's1', userAccountId: 'lead-1' };

  const draft = await agent.sendMessage({ role: 'ROLE_USER', messageId: 'a', parts: [{ data: { issue: { id: '1', fields: { key: 'TEAM-3', summary: 'Team agrees on the new on-call rota' } } } }] }, who);
  const text = draft.status.message.parts.map((p) => ('text' in p ? p.text : '')).join('');
  assert.match(text, /Attested/);
  assert.match(text, /sign off/);

  await agent.sendMessage({ role: 'ROLE_USER', messageId: 'b', contextId: draft.contextId, parts: [{ text: 'approve' }] }, who);
  await agent.idle();
  const done = agent.getTask(draft.id, who)!;
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  assert.match(done.status.message.parts.map((p) => ('text' in p ? p.text : '')).join(''), /Done, with receipts/);
  const [c] = contracts.bySite('s1');
  assert.equal(c!.checks[0]!.kind === 'attestation' && c!.checks[0]!.signedBy, 'lead-1');

  now += 31 * 86_400_000;
  await reconciler.check(c!);
  const [item] = outbox.pending('s1');
  assert.equal(item?.op.kind, 'reopen');
  assert.match(item!.op.text, /sign-off expired/);
});
