// Starts the Still Done remote service.
//   FORGE_APP_ID    our app id (ari:cloud:ecosystem::app/...), from the developer console
//   PORT            default 8080; the service listens on 127.0.0.1 only, behind Caddy
//   DATA_DIR        where the SQLite database lives, default ./data
//   SANDBOX_RUNTIME "runsc" for gVisor; the console stays off without it
//   MAX_SANDBOXES   how many judge sandboxes may exist at once, default 20
// The service needs a Docker daemon on the same host: sandboxes are reached by
// their container IPs on per-site internal networks.
import { chmodSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { StillDoneAgent } from './agent/agent.js';
import { CatalogueDrafter, type SandboxFacts } from './agent/drafter.js';
import { readFacts, TEMPLATE_ROUTES } from './agent/facts.js';
import { TaskStore } from './a2a/tasks.js';
import { jwksKeySource, verifyFit } from './auth/fit.js';
import { Reconciler } from './contract/reconciler.js';
import { ContractStore } from './contract/store.js';
import { openDb } from './db.js';
import { Outbox } from './jira/outbox.js';
import { ACTIONS, BIN_DIR, CapacityError, SandboxManager, type ActionName } from './sandbox/manager.js';
import { RovoActions } from './rovo/actions.js';
import { JiraClient } from './jira/client.js';
import { jiraView, SystemTokens } from './jira/view.js';
import { TargetUnavailable, type TargetResolver } from './contract/runners.js';
import { createServer } from './server.js';
import { McpBridge } from './mcp/bridge.js';
import { RunnerHub } from './runner/hub.js';
import { InstallationStore, sandboxUsage } from './tenants.js';
import { Maintenance } from './sandbox/maintenance.js';

const appId = process.env.FORGE_APP_ID;
if (!appId) throw new Error('FORGE_APP_ID is required');
const dir = process.env.DATA_DIR ?? './data';
mkdirSync(dir, { recursive: true });

const db = openDb(join(dir, 'stilldone.db'));
const contracts = new ContractStore(db);
const tasks = new TaskStore(db);
const installs = new InstallationStore(db);
const outbox = new Outbox(db);
// The sandbox scripts are copied, file by file, into a directory that
// outlives deploys: containers bind-mount it, and deploy.sh replaces the code
// directory, which would leave running containers with an empty /sandbox/bin.
const binDir = join(dir, 'sandbox-bin');
mkdirSync(binDir, { recursive: true });
for (const f of readdirSync(BIN_DIR)) {
  copyFileSync(join(BIN_DIR, f), join(binDir, f));
  // Scripts run inside the sandbox; their mode must not depend on how the code got here (git, a copy, a Mac).
  chmodSync(join(binDir, f), f.endsWith('.sql') ? 0o644 : 0o755);
}
// A sandbox wiped to make room is gone for good, like a reaped one: its
// contracts stop being checked instead of failing forever.
const stopChecking = (siteId: string) => {
  for (const c of contracts.bySite(siteId)) contracts.deactivate(c.id);
};
const sandboxes = new SandboxManager({ lastUsed: sandboxUsage(db), binDir, onEvicted: stopChecking });

const tokens = new SystemTokens({ log: (l) => console.log(l) });
const jiraFor = (siteId: string) => (token: string) => new JiraClient({ cloudId: siteId, token });

/**
 * Where a site's checks run: its sandbox for sandbox checks, Jira for Jira
 * checks. A missing sandbox only makes sandbox checks inconclusive, so a
 * contract of Jira checks alone needs no sandbox.
 */
const runners = new RunnerHub();
/** The Postgres upgrade restarts the database: its checks wait instead of failing. */
const maintenance = new Maintenance();

const targetsFor = async (siteId: string): Promise<TargetResolver> => {
  let sandbox: TargetResolver | undefined;
  let why: unknown;
  try { sandbox = await sandboxes.targets(siteId); } catch (e) { why = e; }
  const missing = (): never => { throw why instanceof TargetUnavailable ? why : new TargetUnavailable(String(why)); };
  return maintenance.guard(siteId, {
    httpBase: (t) => (sandbox ? sandbox.httpBase(t) : missing()),
    pgConfig: (t) => (sandbox ? sandbox.pgConfig(t) : missing()),
    container: (t) => (sandbox ? sandbox.container(t) : missing()),
    jira: () => jiraView(siteId, tokens, jiraFor(siteId)),
    outcomeOf: (issueKey) => {
      const c = contracts.forIssue(siteId, issueKey).find((x) => contracts.isActive(x.id));
      return c ? contracts.status(c.id)?.state : undefined;
    },
    remote: (check) => runners.run(siteId, check),
  });
};

let agent: StillDoneAgent | undefined;
const reconciler = new Reconciler({
  store: contracts,
  targetsFor,
  onEvent: (e) => agent?.onContractEvent(e),
});

const facts = async (siteId: string): Promise<SandboxFacts> => {
  // A paired runner describes the team's own systems; drafts then target those.
  const own = runners.facts(siteId);
  if (own) return own;
  try {
    return await readFacts(await sandboxes.targets(siteId));
  } catch {
    return { tables: [], routes: TEMPLATE_ROUTES, backups: true };
  }
};

agent = new StillDoneAgent({
  tasks, contracts, reconciler, outbox, facts,
  drafter: new CatalogueDrafter(),
  prepare: (siteId) => sandboxes.ensure(siteId),
  workItem: async (siteId, issueKey) => {
    const token = tokens.get(siteId);
    if (!token) return undefined;
    const jira = new JiraClient({ cloudId: siteId, token });
    const [issue, kids] = await Promise.all([jira.issue(issueKey), jira.children(issueKey)]);
    return { ...(issue?.type ? { issueType: issue.type } : {}), childCount: kids.length };
  },
});

/** After a judge acts on the sandbox, re-check that site's contracts at once. */
const recheck = (siteId: string) => {
  for (const c of contracts.bySite(siteId)) void reconciler.check(c.id).catch((e) => console.error('check failed', e));
};

/**
 * Facts for "Ask Still Done": the sandbox's own when it answers, else the
 * template's (every sandbox starts with table orders), so a first question
 * doesn't wait half a minute for a cold sandbox; that starts in the background.
 */
const rovoFacts = async (siteId: string): Promise<SandboxFacts> => {
  try {
    return await readFacts(await sandboxes.targets(siteId));
  } catch {
    void sandboxes.ensure(siteId).catch(() => {});
    return { tables: ['orders'], routes: TEMPLATE_ROUTES, backups: true };
  }
};

const sandboxApi = {
  actions: ACTIONS as Record<string, string>,
  consoleEnabled: sandboxes.consoleEnabled,
  act: async (cloudId: string, action: string) => {
    await sandboxes.ensure(cloudId);
    try {
      return await maintenance.around(cloudId, action, () => sandboxes.act(cloudId, action as ActionName));
    } finally {
      // Look at once, also after a failed action: the judge is watching for the result.
      recheck(cloudId);
    }
  },
  console: async (cloudId: string, kind: 'sql' | 'shell', input: string, service: 'db' | 'app') => {
    await sandboxes.ensure(cloudId);
    const out = await sandboxes.console(cloudId, kind, input, service);
    recheck(cloudId);
    return out;
  },
};
const mcp = new McpBridge({ contracts, checkContract: (id) => reconciler.check(id), sandbox: sandboxApi, facts, log: (l) => console.log(l), comment: (siteId, issueKey, text) => outbox.add(siteId, issueKey, 'comment', text) });

const server = createServer({
  mcp,
  runners,
  agent, installs, contracts, outbox, tasks,
  rovo: new RovoActions({ contracts, reconciler, facts: rovoFacts }),
  tokens,
  verify: (h) => verifyFit(h, { appId, keys: jwksKeySource() }),
  onActivity: (cloudId) => {
    if (sandboxes.has(cloudId)) { sandboxes.touch(cloudId); return; }
    void sandboxes.ensure(cloudId).catch((e) => {
      if (!(e instanceof CapacityError)) console.error(`sandbox for ${cloudId} failed`, e);
    });
  },
  onUninstall: (cloudId) => sandboxes.remove(cloudId),
  checkContract: (id) => reconciler.check(id),
  sandbox: sandboxApi,
});

const reap = async () => {
  for (const siteId of await sandboxes.reapExpired()) stopChecking(siteId);
};

const port = Number(process.env.PORT ?? 8080);
server.listen(port, '127.0.0.1', () => console.log(`still-done listening on 127.0.0.1:${port}`));
agent.recover();
reconciler.start();
setInterval(() => { reap().catch((e) => console.error('reap failed', e)); }, 60_000).unref();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { reconciler.stop(); server.close(); void agent?.idle().then(() => { db.close(); process.exit(0); }); });
}
