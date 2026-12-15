// Starts the Still Done remote service.
//   FORGE_APP_ID    our app id (ari:cloud:ecosystem::app/...), from the developer console
//   PORT            default 8080; the service listens on 127.0.0.1 only, behind Caddy
//   DATA_DIR        where the SQLite database lives, default ./data
//   SANDBOX_RUNTIME "runsc" for gVisor; the console stays off without it
//   MAX_SANDBOXES   how many judge sandboxes may exist at once, default 20
// The service needs a Docker daemon on the same host: sandboxes are reached by
// their container IPs on per-site internal networks.
import { chmodSync, copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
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
import { createServer } from './server.js';
import { InstallationStore, sandboxUsage } from './tenants.js';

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
  chmodSync(join(binDir, f), statSync(join(BIN_DIR, f)).mode & 0o777);
}
const sandboxes = new SandboxManager({ lastUsed: sandboxUsage(db), binDir });

let agent: StillDoneAgent | undefined;
const reconciler = new Reconciler({
  store: contracts,
  targetsFor: (siteId) => sandboxes.targets(siteId),
  onEvent: (e) => agent?.onContractEvent(e),
});

const facts = async (siteId: string): Promise<SandboxFacts> => {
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

const server = createServer({
  agent, installs, contracts, outbox, tasks,
  rovo: new RovoActions({ contracts, reconciler, facts: rovoFacts }),
  verify: (h) => verifyFit(h, { appId, keys: jwksKeySource() }),
  onActivity: (cloudId) => {
    if (sandboxes.has(cloudId)) { sandboxes.touch(cloudId); return; }
    void sandboxes.ensure(cloudId).catch((e) => {
      if (!(e instanceof CapacityError)) console.error(`sandbox for ${cloudId} failed`, e);
    });
  },
  onUninstall: (cloudId) => sandboxes.remove(cloudId),
  sandbox: {
    actions: ACTIONS,
    consoleEnabled: sandboxes.consoleEnabled,
    act: async (cloudId, action) => {
      await sandboxes.ensure(cloudId);
      const done = await sandboxes.act(cloudId, action as ActionName);
      recheck(cloudId);
      return done;
    },
    console: async (cloudId, kind, input, service) => {
      await sandboxes.ensure(cloudId);
      const out = await sandboxes.console(cloudId, kind, input, service);
      recheck(cloudId);
      return out;
    },
  },
});

// A reaped sandbox is gone for good, so its contracts stop being checked
// instead of failing forever.
const reap = async () => {
  for (const siteId of await sandboxes.reapExpired()) {
    for (const c of contracts.bySite(siteId)) contracts.deactivate(c.id);
  }
};

const port = Number(process.env.PORT ?? 8080);
server.listen(port, '127.0.0.1', () => console.log(`still-done listening on 127.0.0.1:${port}`));
agent.recover();
reconciler.start();
setInterval(() => { reap().catch((e) => console.error('reap failed', e)); }, 60_000).unref();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { reconciler.stop(); server.close(); void agent?.idle().then(() => { db.close(); process.exit(0); }); });
}
