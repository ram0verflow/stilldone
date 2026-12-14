import http from 'node:http';
import type { StillDoneAgent } from './agent/agent.js';
import { handleRpc } from './a2a/rpc.js';
import { FitError, cloudIdOf, type FitClaims } from './auth/fit.js';
import type { ContractStore } from './contract/store.js';
import { drainOutbox, JiraClient } from './jira/client.js';
import type { Outbox } from './jira/outbox.js';
import { cloudIdFromAri, type InstallationStore } from './tenants.js';

export interface ServerDeps {
  agent: StillDoneAgent;
  installs: InstallationStore;
  contracts: ContractStore;
  outbox: Outbox;
  /** Verifies the Forge Invocation Token in the Authorization header. */
  verify: (authorization: string | undefined) => Promise<FitClaims>;
  jiraFor?: (cloudId: string, token: string) => JiraClient;
  /** Called when a site installs or uninstalls, e.g. to create or remove its sandbox. */
  onInstall?: (cloudId: string) => void | Promise<void>;
  onUninstall?: (cloudId: string) => void | Promise<void>;
  /** Called before each agent request, e.g. to make sure the site's sandbox is up. */
  onActivity?: (cloudId: string) => void | Promise<void>;
  clock?: () => Date;
}

const MAX_BODY = 1 << 20;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

export function createServer(d: ServerDeps): http.Server {
  const clock = d.clock ?? (() => new Date());
  const jiraFor = d.jiraFor ?? ((cloudId, token) => new JiraClient({ cloudId, token }));

  const authed = async (req: http.IncomingMessage) => {
    const claims = await d.verify(req.headers.authorization);
    const cloudId = cloudIdOf(claims);
    if (!cloudId) throw new FitError('token has no Jira site');
    // The FIT is proof of installation, so a missed install event can't lock a site out.
    if (!d.installs.isActive(cloudId)) {
      d.installs.upsert({ cloudId, installationId: claims.app.installationId, installedAt: clock().toISOString() });
      await d.onInstall?.(cloudId);
    }
    return { claims, cloudId };
  };

  return http.createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });

      if (path === '/a2a/json-rpc') {
        const { claims, cloudId } = await authed(req);
        await d.onActivity?.(cloudId);
        const body = await readBody(req);
        const result = await handleRpc(body, { siteId: cloudId, userAccountId: claims.principal ?? '' }, d.agent);
        return send(res, 200, result);
      }

      if (path === '/atlassian/installed') {
        const { claims, cloudId } = await authed(req);
        const ev = JSON.parse(await readBody(req)) as { context?: string; id?: string; installerAccountId?: string; eventType?: string };
        const evCloud = ev.context ? cloudIdFromAri(ev.context) : undefined;
        if (evCloud && evCloud !== cloudId) return send(res, 400, { error: 'site mismatch' });
        d.installs.upsert({
          cloudId, installationId: ev.id ?? claims.app.installationId, installedAt: clock().toISOString(),
          ...(ev.installerAccountId ? { installerAccountId: ev.installerAccountId } : {}),
        });
        await d.onInstall?.(cloudId);
        return send(res, 200, { ok: true });
      }

      if (path === '/atlassian/uninstall') {
        const { cloudId } = await authed(req);
        d.installs.markRemoved(cloudId, clock().toISOString());
        for (const c of d.contracts.bySite(cloudId)) d.contracts.deactivate(c.id);
        await d.onUninstall?.(cloudId);
        return send(res, 200, { ok: true });
      }

      if (path === '/atlassian/tick') {
        const { cloudId } = await authed(req);
        const token = req.headers['x-forge-oauth-system'];
        if (typeof token !== 'string' || !token) return send(res, 400, { error: 'no system token' });
        const r = await drainOutbox(d.outbox, cloudId, jiraFor(cloudId, token));
        return send(res, 200, r);
      }

      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof FitError) return send(res, 401, { error: 'unauthorized' });
      console.error('request failed', path, e);
      return send(res, 500, { error: 'internal' });
    }
  });
}
