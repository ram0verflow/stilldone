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
  /** The site's sandbox, for the issue panel's "break it" menu. */
  sandbox?: {
    act(siteId: string, action: string): Promise<string>;
    actions: Record<string, string>;
    /** Free-form SQL or shell inside the caller's own sandbox. */
    console?(siteId: string, kind: 'sql' | 'shell', input: string, service: 'db' | 'app'): Promise<{ ok: boolean; output: string }>;
  };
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

class BadRequest extends Error {}

async function readJson<T>(req: http.IncomingMessage): Promise<T> {
  const raw = await readBody(req);
  try { return JSON.parse(raw || '{}') as T; } catch { throw new BadRequest('body is not JSON'); }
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
        const ev = await readJson<{ context?: string; id?: string; installerAccountId?: string; eventType?: string }>(req);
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

      // Called by the Forge issue panel (invokeRemote), so the FIT names the site and user.
      if (path === '/panel/issue') {
        const { cloudId } = await authed(req);
        const { issueKey } = await readJson<{ issueKey?: string }>(req);
        if (typeof issueKey !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) return send(res, 400, { error: 'bad issueKey' });
        const items = d.contracts.bySite(cloudId).filter((c) => c.issueKey === issueKey).map((c) => ({
          contract: c, status: d.contracts.status(c.id) ?? null, history: d.contracts.history(c.id, 20),
        }));
        return send(res, 200, { issueKey, contracts: items, actions: d.sandbox?.actions ?? {} });
      }

      if (path === '/panel/act') {
        const { cloudId } = await authed(req);
        const { action } = await readJson<{ action?: string }>(req);
        if (!d.sandbox || typeof action !== 'string' || !Object.hasOwn(d.sandbox.actions, action)) return send(res, 400, { error: 'unknown action' });
        const done = await d.sandbox.act(cloudId, action);
        return send(res, 200, { ok: true, done });
      }

      if (path === '/panel/console') {
        const { cloudId } = await authed(req);
        const { kind, input, service = 'db' } = await readJson<{ kind?: string; input?: string; service?: string }>(req);
        if (!d.sandbox?.console) return send(res, 404, { error: 'console not available' });
        if ((kind !== 'sql' && kind !== 'shell') || typeof input !== 'string' || (service !== 'db' && service !== 'app')) {
          return send(res, 400, { error: 'kind must be sql or shell, service db or app, and input text' });
        }
        try {
          return send(res, 200, await d.sandbox.console(cloudId, kind, input, service));
        } catch (e) {
          return send(res, 400, { error: e instanceof Error ? e.message : 'console failed' });
        }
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
      if (e instanceof BadRequest) return send(res, 400, { error: e.message });
      console.error('request failed', path, e);
      return send(res, 500, { error: 'internal' });
    }
  });
}
