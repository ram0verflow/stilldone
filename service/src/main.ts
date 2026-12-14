// Starts the Still Done remote service.
//   FORGE_APP_ID   our app id (ari:cloud:ecosystem::app/...), from the developer console
//   PORT           default 8080
//   DATA_DIR       where SQLite files live, default ./data
//   SANDBOX_HOST   host where sandbox ports are published, default 127.0.0.1
// The service needs a Docker daemon on the same host: sandboxes are reached by
// their container IPs on per-site internal networks.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { StillDoneAgent } from './agent/agent.js';
import { TemplateDrafter } from './agent/drafter.js';
import { TaskStore } from './a2a/tasks.js';
import { jwksKeySource, verifyFit } from './auth/fit.js';
import { Reconciler } from './contract/reconciler.js';
import { ContractStore } from './contract/store.js';
import { Outbox } from './jira/outbox.js';
import { ACTIONS, SandboxManager, type ActionName } from './sandbox/manager.js';
import { createServer } from './server.js';
import { InstallationStore } from './tenants.js';

const appId = process.env.FORGE_APP_ID;
if (!appId) throw new Error('FORGE_APP_ID is required');
const dir = process.env.DATA_DIR ?? './data';
mkdirSync(dir, { recursive: true });

const contracts = new ContractStore(join(dir, 'contracts.db'));
const tasks = new TaskStore(join(dir, 'tasks.db'));
const installs = new InstallationStore(join(dir, 'installs.db'));
const outbox = new Outbox(join(dir, 'outbox.db'));
const sandboxes = new SandboxManager({ host: process.env.SANDBOX_HOST ?? '127.0.0.1' });

let agent: StillDoneAgent | undefined;
const reconciler = new Reconciler({
  store: contracts,
  targetsFor: (siteId) => sandboxes.targets(siteId),
  onEvent: (e) => agent?.onContractEvent(e),
});
agent = new StillDoneAgent({ tasks, contracts, reconciler, outbox, drafter: new TemplateDrafter() });

const keys = jwksKeySource();
const server = createServer({
  agent, installs, contracts, outbox,
  verify: (h) => verifyFit(h, { appId, keys }),
  onInstall: async (cloudId) => { await sandboxes.ensure(cloudId); },
  onUninstall: async (cloudId) => { await sandboxes.remove(cloudId); },
  onActivity: async (cloudId) => { await sandboxes.ensure(cloudId); },
  sandbox: {
    actions: ACTIONS,
    act: async (cloudId, action) => {
      await sandboxes.ensure(cloudId);
      const done = await sandboxes.act(cloudId, action as ActionName);
      // Re-check this site's contracts now, so the judge sees the effect at once.
      for (const c of contracts.bySite(cloudId)) void reconciler.check(c).catch((e) => console.error('check failed', e));
      return done;
    },
    console: async (cloudId, kind, input, service) => {
      await sandboxes.ensure(cloudId);
      const out = await sandboxes.console(cloudId, kind, input, service);
      for (const c of contracts.bySite(cloudId)) void reconciler.check(c).catch((e) => console.error('check failed', e));
      return out;
    },
  },
});

// Sandboxes outlive restarts; contracts on a reaped sandbox stop being checked,
// otherwise every ticket on that site would "break" when its demo ends.
await sandboxes.rehydrate();
const reap = async () => {
  for (const siteId of await sandboxes.reapExpired()) {
    for (const c of contracts.bySite(siteId)) contracts.deactivate(c.id);
  }
};

const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`still-done listening on :${port}`));
reconciler.start(5_000);
setInterval(() => { reap().catch((e) => console.error('reap failed', e)); }, 60_000).unref();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { reconciler.stop(); server.close(); void agent?.idle().then(() => process.exit(0)); });
}
