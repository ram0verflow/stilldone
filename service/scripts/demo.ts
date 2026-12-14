// Runs the whole Still Done loop on this machine, with no Jira and no AI:
// a sandbox, three work items, draft → approve → verify, breaks, the reopen
// comment Jira would get, the repair and the close comment.
//   npm run demo            (needs Docker)
//   npm run demo -- --keep  (leaves the sandbox running afterwards)
import { StillDoneAgent } from '../src/agent/agent.js';
import { CatalogueDrafter } from '../src/agent/drafter.js';
import { readFacts } from '../src/agent/facts.js';
import { TaskStore } from '../src/a2a/tasks.js';
import type { A2ATask } from '../src/a2a/types.js';
import { Reconciler } from '../src/contract/reconciler.js';
import { ContractStore } from '../src/contract/store.js';
import { openDb } from '../src/db.js';
import { Outbox } from '../src/jira/outbox.js';
import { SandboxManager, type ActionName } from '../src/sandbox/manager.js';

const SITE = 'demo-site';
const keep = process.argv.includes('--keep');
const say = (t: A2ATask) => t.status.message.parts.map((p) => ('text' in p ? p.text : '')).join('');
const h = (s: string) => console.log(`\n\x1b[1m== ${s}\x1b[0m`);

const db = openDb();
const contracts = new ContractStore(db);
const outbox = new Outbox(db);
const tasks = new TaskStore(db);
const sandboxes = new SandboxManager();
let agent: StillDoneAgent;
const reconciler = new Reconciler({
  store: contracts, targetsFor: (s) => sandboxes.targets(s), onEvent: (e) => agent.onContractEvent(e), confirmDelayMs: 0,
});
agent = new StillDoneAgent({
  tasks, contracts, reconciler, outbox, drafter: new CatalogueDrafter(),
  prepare: (s) => sandboxes.ensure(s), facts: async (s) => readFacts(await sandboxes.targets(s)),
});
const caller = { siteId: SITE };

const tickets = [
  { key: 'OPS-12', summary: 'Nightly backups of the shop database restore cleanly', description: 'pg_dump runs nightly; a backup only counts if it restores.' },
  { key: 'OPS-13', summary: 'Shop API health endpoint answers within 500 ms', description: 'GET /health must return 200.' },
  { key: 'OPS-14', summary: 'Update postgres to v16', description: 'Keep every order in the orders table.' },
];

/** Prints what Jira would receive, as if the outbox had been sent. */
function flushOutbox(): void {
  const items = outbox.claim(SITE, 50);
  if (!items.length) console.log('(nothing sent to Jira)');
  for (const i of items) {
    console.log(`\n[Jira] ${i.kind.toUpperCase()} ${i.issueKey}\n${i.text}`);
    outbox.done(i.id);
  }
}

/** Checks every contract until it settles (a break takes two checks: suspect, then broken). */
async function settle(): Promise<void> {
  for (let i = 0; i < 2; i++) for (const c of contracts.bySite(SITE)) await reconciler.check(c.id);
}

async function act(action: ActionName): Promise<void> {
  h(`In the sandbox: ${await sandboxes.act(SITE, action)}`);
  await settle();
  flushOutbox();
}

try {
  h('Creating the site sandbox (Postgres 14 + app on an isolated network)');
  await sandboxes.ensure(SITE);

  for (const t of tickets) {
    h(`${t.key} is assigned to Still Done`);
    const first = await agent.sendMessage({
      role: 'ROLE_USER', messageId: `${t.key}-1`,
      parts: [{ text: `You have been assigned to ${t.key}` }, { data: { userAccountId: 'judge-1', invocationType: 'ISSUE_ASSIGNMENT', issue: { id: t.key, fields: { key: t.key, summary: t.summary, description: t.description } } } }],
    }, caller);
    await agent.idle();
    console.log(say(agent.getTask(first.id, caller)!));
    await agent.sendMessage({ role: 'ROLE_USER', messageId: `${t.key}-2`, contextId: first.contextId, parts: [{ text: 'approve' }] }, caller);
    console.log('\n> approve');
    await agent.idle();
    console.log(say(agent.getTask(first.id, caller)!));
    flushOutbox();
  }

  await act('upgrade-db');
  await act('delete-backup');
  await act('take-backup');
  await act('revoke-app-login');
  await act('restore-app-login');
} finally {
  if (keep) console.log('\nSandbox left running.');
  else await sandboxes.remove(SITE);
}
