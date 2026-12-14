// Runs the whole Still Done loop on this machine, with no Jira and no AI:
// a sandbox, three work items, draft → approve → verify, a break, the
// reopen comment Jira would get, the repair and the close comment.
//   npm run demo            (needs Docker)
//   npm run demo -- --keep  (leaves the sandbox running afterwards)
import { StillDoneAgent } from '../src/agent/agent.js';
import { TemplateDrafter } from '../src/agent/drafter.js';
import { TaskStore } from '../src/a2a/tasks.js';
import { Reconciler } from '../src/contract/reconciler.js';
import { ContractStore } from '../src/contract/store.js';
import { Outbox } from '../src/jira/outbox.js';
import { SandboxManager, type ActionName } from '../src/sandbox/manager.js';
import type { A2ATask } from '../src/a2a/types.js';

const SITE = 'demo-site';
const keep = process.argv.includes('--keep');
const say = (t: A2ATask) => t.status.message.parts.map((p) => ('text' in p ? p.text : '')).join('');
const h = (s: string) => console.log(`\n\x1b[1m== ${s}\x1b[0m`);

const contracts = new ContractStore();
const outbox = new Outbox();
const sandboxes = new SandboxManager();
let agent: StillDoneAgent;
const reconciler = new Reconciler({
  store: contracts, targetsFor: (s) => sandboxes.targets(s), onEvent: (e) => agent.onContractEvent(e), confirmDelayMs: 500,
});
agent = new StillDoneAgent({ tasks: new TaskStore(), contracts, reconciler, outbox, drafter: new TemplateDrafter() });
const caller = { siteId: SITE, userAccountId: 'judge-1' };

const tickets = [
  { key: 'OPS-12', summary: 'Nightly backups of the shop database restore cleanly', description: 'pg_dump runs nightly; a backup only counts if it restores.' },
  { key: 'OPS-13', summary: 'Shop API health endpoint answers within 500 ms', description: 'GET /health must return 200.' },
  { key: 'OPS-14', summary: 'Upgrade Postgres to 16', description: 'The shop database must run Postgres 16 and table orders must keep its rows.' },
];

async function flushOutbox(): Promise<void> {
  const items = outbox.pending(SITE);
  if (!items.length) console.log('(nothing sent to Jira)');
  for (const i of items) {
    console.log(`\n[Jira] ${i.op.kind.toUpperCase()} ${i.op.issueKey}\n${i.op.text}`);
    outbox.done(i.id);
  }
}

async function breakIt(action: ActionName): Promise<void> {
  h(`In the sandbox: ${await sandboxes.act(SITE, action)}`);
  for (const c of contracts.bySite(SITE)) await reconciler.check(c);
  await flushOutbox();
}

try {
  h('Creating the site sandbox (Postgres + app on an isolated network)');
  const info = await sandboxes.ensure(SITE);
  console.log(`db ${info.dbIp}, app ${info.appIp}`);

  for (const t of tickets) {
    h(`${t.key} is assigned to Still Done`);
    const draft = await agent.sendMessage({
      role: 'ROLE_USER', messageId: `${t.key}-1`,
      parts: [{ data: { invocationType: 'ISSUE_ASSIGNMENT', issue: { id: t.key, fields: { key: t.key, summary: t.summary, description: t.description } } } }],
    }, caller);
    console.log(say(draft));
    const working = await agent.sendMessage({ role: 'ROLE_USER', messageId: `${t.key}-2`, contextId: draft.contextId, parts: [{ text: 'approve' }] }, caller);
    console.log(`\n> approve\n${say(working)}`);
    await agent.idle();
    console.log(say(agent.getTask(draft.id, caller)!));
  }

  await breakIt('upgrade-db');
  await breakIt('delete-backup');
  await breakIt('take-backup');
  await breakIt('revoke-app-login');
  await breakIt('restore-app-login');
} finally {
  if (keep) console.log(`\nSandbox left running. Remove it with: docker rm -f $(docker ps -aq --filter label=stilldone.site=${SITE})`);
  else await sandboxes.remove(SITE);
}
