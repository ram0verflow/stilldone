import http from 'node:http';
import type { StillDoneAgent } from './agent/agent.js';
import { handleRpc } from './a2a/rpc.js';
import type { Role } from './agent/roles.js';
import type { McpBridge } from './mcp/bridge.js';
import type { RunnerHub } from './runner/hub.js';
import { timelineOf } from './contract/timeline.js';
import { overview, ProjectNotVisible, quickTest, seedSample, type ProjectJira, type SampleItem } from './project.js';
import type { TaskStore } from './a2a/tasks.js';
import { FitError, cloudIdOf, type FitClaims } from './auth/fit.js';
import type { ContractStore } from './contract/store.js';
import { drainOutbox, JiraClient } from './jira/client.js';
import { PRIVACY, SUPPORT, TERMS } from './legal.js';

const PAGES: Record<string, string> = { '/privacy': PRIVACY, '/terms': TERMS, '/support': SUPPORT };
import type { Outbox } from './jira/outbox.js';
import { NotVisible, ROVO_ACTIONS, type JiraReader, type RovoActions } from './rovo/actions.js';
import type { SystemTokens } from './jira/view.js';
import { cloudIdFromAri, type InstallationStore } from './tenants.js';

/** The issue panel's module key in forge/manifest.yml. */
export const PANEL_MODULE_KEY = 'still-done-panel';
/** The project page's module key. */
export const PROJECT_MODULE_KEY = 'still-done-project';
/** UI modules run in the user's browser: each may reach only its own routes. */
const UI_ROUTES: Record<string, string> = { '/panel/': PANEL_MODULE_KEY, '/project/': PROJECT_MODULE_KEY };
/** The sandbox actions the project page's quick test offers: make it true, break it, fix it. */
export const QUICK_TEST_ACTIONS = ['upgrade-db', 'delete-orders', 'restore-orders'] as const;

export interface SandboxApi {
  actions: Record<string, string>;
  act(siteId: string, action: string): Promise<string>;
  consoleEnabled: boolean;
  console(siteId: string, kind: 'sql' | 'shell', input: string, service: 'db' | 'app'): Promise<{ ok: boolean; output: string }>;
}

export interface ServerDeps {
  agent: StillDoneAgent;
  installs: InstallationStore;
  contracts: ContractStore;
  outbox: Outbox;
  tasks: TaskStore;
  /** Verifies the Forge Invocation Token in the Authorization header. */
  verify: (authorization: string | undefined) => Promise<FitClaims>;
  jiraFor?: (cloudId: string, token: string) => JiraClient;
  /**
   * Called (not awaited) on every verified request from a site, e.g. to make
   * sure its sandbox exists. Never blocks a response.
   */
  onActivity?: (cloudId: string) => void;
  /** Called when a site uninstalls; should remove its sandbox. */
  onUninstall?: (cloudId: string) => Promise<void>;
  sandbox?: SandboxApi;
  /** The native Rovo agent's actions ("Ask Still Done"). */
  rovo?: RovoActions;
  /** Reads Jira as the user who asked (their x-forge-oauth-user token). */
  jiraAsUser?: (cloudId: string, userToken: string) => JiraReader;
  /** Latest app system token per site, in memory, for checks that read Jira. */
  tokens?: SystemTokens;
  /** Jira as the user looking at the project page. */
  projectJira?: (cloudId: string, userToken: string) => ProjectJira;
  /** Still Done as an MCP server for coding agents, paired from the panel. */
  mcp?: McpBridge;
  /** Private-network runners, paired from the panel with the same code box. */
  runners?: RunnerHub;
  /** Runs a contract's checks now (the panel's "Check now"). */
  checkContract?: (contractId: string) => Promise<unknown>;
  clock?: () => Date;
  log?: (line: string) => void;
  /**
   * How long /panel/act waits for an action before answering 202 and letting
   * it finish in the background. Forge gives a panel's remote call 25 s, and
   * the Postgres upgrade alone takes about a minute.
   */
  actWaitMs?: number;
  /** How long /project/seed waits for the sample's checks before answering (Forge allows 25 s). */
  seedWaitMs?: number;
}

/** A sandbox action the panel started, and how the last one ended, per site. */
interface ActionRun { action: string; startedAt: string }
interface ActionResult { action: string; ok: boolean; message: string; at: string }

const MAX_BODY = 1 << 20;

class BadRequest extends Error {}
class Forbidden extends Error {}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new BadRequest('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' && v ? v : undefined;
}

async function readJson<T>(req: http.IncomingMessage): Promise<T> {
  const raw = await readBody(req);
  try { return JSON.parse(raw || '{}') as T; } catch { throw new BadRequest('body is not JSON'); }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/**
 * Which part of our Forge app made the call. Only our app can mint tokens
 * for us, but the issue panel, our one UI module, runs in the user's browser
 * and picks its own path, so panel calls may only reach the panel routes.
 * The module key is set by Atlassian in the signed token.
 */
/** The Forge module allowed to call each backend route. */
const ROUTE_OWNERS: Record<string, string> = {
  '/a2a/json-rpc': 'still-done-agent',
  '/a2a/pm': 'still-done-pm',
  '/a2a/sre': 'still-done-sre',
  '/a2a/qa': 'still-done-qa',
  '/atlassian/installed': 'installed-trigger',
  '/atlassian/uninstall': 'uninstall-trigger',
  '/atlassian/tick': 'outbox-tick',
};

/** The specialist agents' routes; '/a2a/json-rpc' is the generalist. */
const TEAM_ROUTES: Record<string, Role> = { '/a2a/pm': 'pm', '/a2a/sre': 'sre', '/a2a/qa': 'qa' };

function caller(c: FitClaims): { type: string; key: string; fromUi: boolean } {
  const type = c.app.module?.type ?? '';
  const key = c.app.module?.key ?? '';
  return { type, key, fromUi: Object.values(UI_ROUTES).includes(key) };
}

export function createServer(d: ServerDeps): http.Server {
  const clock = d.clock ?? (() => new Date());
  const log = d.log ?? ((l) => console.log(l));
  const jiraFor = d.jiraFor ?? ((cloudId, token) => new JiraClient({ cloudId, token }));
  const seenModules = new Set<string>();
  const actWaitMs = d.actWaitMs ?? 15_000;
  const running = new Map<string, ActionRun>();
  const lastAction = new Map<string, ActionResult>();
  const draining = new Set<string>();

  /** Sends a site's queued Jira updates in the background, one drain per site at a time. */
  const again = new Map<string, string>();
  const drain = (cloudId: string, token: string) => {
    // A change queued while a drain runs gets one more pass afterwards.
    if (draining.has(cloudId)) { again.set(cloudId, token); return; }
    draining.add(cloudId);
    void drainOutbox(d.outbox, cloudId, jiraFor(cloudId, token))
      .then((r) => { if (r.sent || r.failed) log(`outbox ${cloudId}: sent ${r.sent}, failed ${r.failed}`); })
      .catch((e) => log(`outbox drain failed: ${String(e)}`))
      .finally(() => {
        draining.delete(cloudId);
        const next = again.get(cloudId);
        if (next) { again.delete(cloudId); drain(cloudId, next); }
      });
  };

  // A change queued between requests goes out at once when the site's last
  // system token is still good, instead of waiting for the next 5-minute tick.
  const unsubscribe = d.outbox.onAdd((cloudId) => {
    const token = d.tokens?.get(cloudId);
    if (token) drain(cloudId, token);
  });

  const authed = async (req: http.IncomingMessage, path: string) => {
    const claims = await d.verify(req.headers.authorization);
    const cloudId = cloudIdOf(claims);
    if (!cloudId) throw new FitError('token has no Jira site');
    const who = caller(claims);
    const uiPrefix = Object.keys(UI_ROUTES).find((pre) => path.startsWith(pre));
    if (!!uiPrefix !== who.fromUi || (uiPrefix && who.key !== UI_ROUTES[uiPrefix])) {
      throw new Forbidden(`${who.type || 'unknown'}:${who.key || 'unknown'} may not call ${path}`);
    }
    // Backend routes take calls only from the module that owns them (the keys Jira sends live).
    const owner = ROUTE_OWNERS[path];
    if (owner && who.key !== owner) throw new Forbidden(`${who.type || 'unknown'}:${who.key || 'unknown'} may not call ${path}`);
    // Rovo actions run with the user's words as input, so each may reach only its own route.
    const rovoRoute = path.startsWith('/rovo/');
    if (rovoRoute !== (who.type === 'core:action') || (rovoRoute && ROVO_ACTIONS[who.key] !== path)) {
      throw new Forbidden(`${who.type || 'unknown'}:${who.key || 'unknown'} may not call ${path}`);
    }
    const shape = `${path} ${who.type}:${who.key} principal=${claims.principal ? 'yes' : 'no'} systemToken=${req.headers['x-forge-oauth-system'] ? 'yes' : 'no'} userToken=${req.headers['x-forge-oauth-user'] ? 'yes' : 'no'}`;
    if (!seenModules.has(shape)) { seenModules.add(shape); log(`first call: ${shape}`); }
    // The token is proof of installation, so a missed install event can't lock a site out.
    // An uninstall must not re-register the site or wake its sandbox just before both are removed.
    const leaving = path === '/atlassian/uninstall';
    if (!leaving && !d.installs.isActive(cloudId)) {
      d.installs.upsert({ cloudId, installationId: claims.app.installationId, installedAt: clock().toISOString() });
    }
    if (!leaving) d.onActivity?.(cloudId);
    const system = req.headers['x-forge-oauth-system'];
    if (typeof system === 'string' && system) {
      d.tokens?.put(cloudId, system);
      drain(cloudId, system);
    }
    return { claims, cloudId };
  };

  let helloTimes: number[] = [];
  const server = http.createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    try {
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
      if (req.method === 'GET' && Object.hasOwn(PAGES, path)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' });
        return res.end(PAGES[path]);
      }
      // MCP for coding agents. No Forge token: a session is useless until a
      // person in Jira pairs it from the panel (see mcp/bridge.ts).
      if (path === '/mcp' && d.mcp) {
        if (req.method === 'DELETE') return send(res, d.mcp.end(header(req, 'mcp-session-id')) ? 200 : 404, {});
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }).end(); return; }
        const r = await d.mcp.handle(await readBody(req), header(req, 'mcp-session-id'));
        if (r.body === undefined) { res.writeHead(r.status, r.headers).end(); return; }
        res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers }).end(JSON.stringify(r.body));
        return;
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });

      // Private-network runners connect out to us; see runner/hub.ts. Like
      // /mcp there is no Forge token: a runner does nothing until a person
      // in Jira enters its code in the panel.
      if (path.startsWith('/runner/') && d.runners) {
        const hub = d.runners;
        if (path === '/runner/hello') {
          const now = Date.now();
          helloTimes = helloTimes.filter((t) => now - t < 60_000);
          if (helloTimes.length >= 30) return send(res, 429, { error: 'Too many runners starting; try again in a minute.' });
          helloTimes.push(now);
          const b = await readJson<{ name?: string; facts?: Record<string, unknown> }>(req);
          const r = hub.hello(String(b.name ?? ''), (b.facts ?? {}) as never);
          return 'error' in r ? send(res, 503, r) : send(res, 200, r);
        }
        const auth = header(req, 'authorization');
        if (path === '/runner/next') {
          const b = await readJson<{ facts?: Record<string, unknown> }>(req);
          const r = await hub.next(auth, b.facts as never);
          return send(res, r.status === 'unknown' ? 401 : 200, r);
        }
        if (path === '/runner/result') {
          const b = await readJson<{ jobId?: string; evidence?: Record<string, unknown> }>(req);
          if (typeof b.jobId !== 'string') return send(res, 400, { error: 'bad jobId' });
          return send(res, hub.result(auth, b.jobId, (b.evidence ?? {}) as never) ? 200 : 404, {});
        }
        return send(res, 404, { error: 'not found' });
      }

      // The generalist and its three teammates: one route each, so the role comes from the signed module key.
      if (path === '/a2a/json-rpc' || Object.hasOwn(TEAM_ROUTES, path)) {
        const { claims, cloudId } = await authed(req, path);
        const body = await readBody(req);
        const role = TEAM_ROUTES[path];
        const result = await handleRpc(body, { siteId: cloudId, ...(claims.principal ? { principal: claims.principal } : {}), ...(role ? { role } : {}) }, d.agent);
        return send(res, 200, result);
      }

      if (path === '/atlassian/installed') {
        const { claims, cloudId } = await authed(req, path);
        const ev = await readJson<{ context?: string; id?: string; installerAccountId?: string }>(req);
        const evCloud = ev.context ? cloudIdFromAri(ev.context) : undefined;
        if (evCloud && evCloud !== cloudId) return send(res, 400, { error: 'site mismatch' });
        d.installs.upsert({
          cloudId, installationId: ev.id ?? claims.app.installationId, installedAt: clock().toISOString(),
          ...(ev.installerAccountId ? { installerAccountId: ev.installerAccountId } : {}),
        });
        return send(res, 200, { ok: true });
      }

      if (path === '/atlassian/uninstall') {
        const { cloudId } = await authed(req, path);
        d.installs.markRemoved(cloudId, clock().toISOString());
        d.tokens?.drop(cloudId);
        d.contracts.purgeSite(cloudId);
        d.outbox.purgeSite(cloudId);
        d.tasks.purgeSite(cloudId);
        d.mcp?.unpairSite(cloudId);
        d.runners?.unpairSite(cloudId);
        void d.onUninstall?.(cloudId).catch((e) => log(`sandbox removal failed: ${String(e)}`));
        return send(res, 200, { ok: true });
      }

      // The scheduled trigger: authed() already started a drain with its token.
      if (path === '/atlassian/tick') {
        await authed(req, path);
        if (!req.headers['x-forge-oauth-system']) return send(res, 400, { error: 'no system token' });
        return send(res, 202, { ok: true });
      }

      // The issue panel. The work item comes from the signed token, so a
      // user can only see the work item they are looking at.
      if (path === '/panel/issue' || path === '/panel/check') {
        const { claims, cloudId } = await authed(req, path);
        const body = await readJson<{ issueKey?: string }>(req);
        // The work item comes from the signed token only; the body may at most repeat it.
        const issueKey = claims.context?.extension?.issue?.key;
        if (typeof issueKey !== 'string' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(issueKey)) return send(res, 400, { error: 'bad issueKey' });
        if (body.issueKey && body.issueKey !== issueKey) return send(res, 403, { error: 'work item mismatch' });
        if (path === '/panel/check' && d.checkContract) {
          // Only this site's active contracts on the work item the panel is shown on.
          const active = d.contracts.forIssue(cloudId, issueKey).filter((c) => d.contracts.isActive(c.id));
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.all(active.map((c) => d.checkContract!(c.id).catch((e) => log(`check ${c.id} failed: ${String(e)}`)))),
            new Promise((ok) => { timer = setTimeout(ok, 15_000); }),
          ]);
          clearTimeout(timer);
        }
        const items = d.contracts.forIssue(cloudId, issueKey).map((c) => ({
          contract: c, status: d.contracts.status(c.id) ?? null, history: d.contracts.history(c.id, 1),
          timeline: timelineOf(c, d.contracts.history(c.id, 8)),
        }));
        return send(res, 200, {
          issueKey, contracts: items, actions: d.sandbox?.actions ?? {}, console: !!d.sandbox?.consoleEnabled,
          running: running.get(cloudId) ?? null, lastAction: lastAction.get(cloudId) ?? null,
          pendingJiraUpdates: d.outbox.pending(cloudId).filter((o) => o.issueKey === issueKey).length,
          ...(d.mcp ? { codingAgents: d.mcp.pairedOn(cloudId) } : {}),
          ...(d.runners?.status(cloudId) ? { runner: d.runners.status(cloudId) } : {}),
        });
      }

      // A person pairs a coding agent's MCP session with this site, or ends all of them.
      if (path === '/panel/pair' || path === '/panel/unpair') {
        const { claims, cloudId } = await authed(req, path);
        if (!d.mcp && !d.runners) return send(res, 404, { error: 'not found' });
        if (path === '/panel/unpair') return send(res, 200, { ok: true, ended: (d.mcp?.unpairSite(cloudId) ?? 0) + (d.runners?.unpairSite(cloudId) ?? 0) });
        const { code } = await readJson<{ code?: string }>(req);
        if (typeof code !== 'string' || code.length > 20) return send(res, 400, { error: 'Enter the code the coding agent showed.' });
        // The same box pairs a private-network runner: its code is one the hub handed out.
        if (d.runners?.hasCode(code)) {
          const r = d.runners.approve(code, cloudId);
          log(`runner paired on ${cloudId}: ${r.ok}`);
          return r.ok ? send(res, 200, { ok: true, runner: d.runners.status(cloudId), codingAgents: d.mcp?.pairedOn(cloudId) ?? 0 }) : send(res, 400, { error: r.error });
        }
        if (!d.mcp) return send(res, 400, { error: 'That code is unknown or expired.' });
        const r = d.mcp.approve(code, cloudId, claims.principal);
        return r.ok ? send(res, 200, { ok: true, codingAgents: d.mcp.pairedOn(cloudId) }) : send(res, 400, { error: r.error });
      }

      if (path === '/panel/act' || path === '/project/act') {
        const { cloudId } = await authed(req, path);
        const { action } = await readJson<{ action?: string }>(req);
        if (!d.sandbox || typeof action !== 'string' || !Object.hasOwn(d.sandbox.actions, action)) return send(res, 400, { error: 'unknown action' });
        // The project page offers only the quick test's three steps; the panel has the rest.
        if (path === '/project/act' && !(QUICK_TEST_ACTIONS as readonly string[]).includes(action)) return send(res, 400, { error: 'unknown action' });
        const busy = running.get(cloudId);
        if (busy) return send(res, 409, { error: `"${d.sandbox.actions[busy.action] ?? busy.action}" is still running` });
        running.set(cloudId, { action, startedAt: clock().toISOString() });
        const finished = d.sandbox.act(cloudId, action).then(
          (done): ActionResult => ({ action, ok: true, message: done, at: clock().toISOString() }),
          (e: unknown): ActionResult => ({ action, ok: false, message: e instanceof Error ? e.message : String(e), at: clock().toISOString() }),
        ).then((r) => {
          running.delete(cloudId);
          lastAction.set(cloudId, r);
          if (!r.ok) log(`action ${action} failed for ${cloudId}: ${r.message}`);
          return r;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const r = await Promise.race([finished, new Promise<undefined>((ok) => { timer = setTimeout(() => ok(undefined), actWaitMs); })]);
        clearTimeout(timer);
        // Still running: the panel polls /panel/issue until `running` clears.
        if (!r) return send(res, 202, { ok: true, started: true, action });
        return r.ok ? send(res, 200, { ok: true, done: r.message }) : send(res, 400, { error: r.message });
      }

      if (path === '/panel/console') {
        const { cloudId } = await authed(req, path);
        const { kind, input, service = 'db' } = await readJson<{ kind?: string; input?: string; service?: string }>(req);
        if (!d.sandbox?.consoleEnabled) return send(res, 403, { error: 'the console needs gVisor on this host' });
        if ((kind !== 'sql' && kind !== 'shell') || typeof input !== 'string' || (service !== 'db' && service !== 'app')) {
          return send(res, 400, { error: 'kind must be sql or shell, service db or app, and input text' });
        }
        try {
          return send(res, 200, await d.sandbox.console(cloudId, kind, input, service));
        } catch (e) {
          return send(res, 400, { error: e instanceof Error ? e.message : 'console failed' });
        }
      }

      // The project page: what Still Done watches in this project, read as the person looking.
      if (path === '/project/overview' || path === '/project/seed') {
        const { claims, cloudId } = await authed(req, path);
        const userToken = req.headers['x-forge-oauth-user'];
        if (typeof userToken !== 'string' || !userToken) return send(res, 400, { error: 'Still Done needs to read Jira as you, and no user token came with this request.' });
        const body = await readJson<{ projectKey?: string }>(req);
        // From the signed token when Jira puts it there; otherwise the body, checked against what the user can see.
        const projectKey = String(claims.context?.extension?.project?.key ?? body.projectKey ?? '').toUpperCase();
        const jira = (d.projectJira ?? ((c, t) => new JiraClient({ cloudId: c, token: t })))(cloudId, userToken);
        try {
          if (path === '/project/seed') {
            // The sample's checks are set up in order, children first, so the Epic's roll-up sees them.
            const watch = async (items: SampleItem[]) => {
              for (const i of items) await d.agent.adopt(cloudId, i, claims.principal).catch((e) => log(`sample watch on ${i.issueKey} failed: ${String(e)}`));
            };
            const isWatched = (k: string) => d.contracts.forIssue(cloudId, k).some((c) => d.contracts.isActive(c.id));
            return send(res, 200, await seedSample(projectKey, jira, { watch, isWatched, ...(d.seedWaitMs !== undefined ? { waitMs: d.seedWaitMs } : {}) }));
          }
          const page = await overview(d.contracts, cloudId, projectKey, jira);
          return send(res, 200, {
            ...page, codingAgents: d.mcp?.pairedOn(cloudId) ?? 0,
            // The quick test runs on this page: its progress, the sandbox action under way, and Jira updates still queued.
            quickTest: quickTest(d.contracts, cloudId, projectKey),
            actions: Object.fromEntries(QUICK_TEST_ACTIONS.filter((a) => d.sandbox && Object.hasOwn(d.sandbox.actions, a)).map((a) => [a, d.sandbox!.actions[a]])),
            running: running.get(cloudId) ?? null, lastAction: lastAction.get(cloudId) ?? null,
            pendingJiraUpdates: d.outbox.pending(cloudId).filter((o) => o.issueKey.startsWith(`${projectKey}-`)).length,
          });
        } catch (e) {
          if (e instanceof ProjectNotVisible) return send(res, 403, { error: e.message });
          throw e;
        }
      }

      if (path.startsWith('/rovo/')) {
        const { claims, cloudId } = await authed(req, path);
        if (!d.rovo) return send(res, 404, { error: 'not found' });
        const userToken = req.headers['x-forge-oauth-user'];
        if (typeof userToken !== 'string' || !userToken) return send(res, 400, { error: 'Still Done needs to read Jira as you, and no user token came with this request.' });
        const body = await readJson<{ issueKey?: unknown; request?: unknown }>(req);
        const issueKey = String(body.issueKey ?? claims.context?.jira?.issueKey ?? '').trim().toUpperCase();
        const request = typeof body.request === 'string' ? body.request.slice(0, 2000) : '';
        const jira = (d.jiraAsUser ?? ((c, t) => new JiraClient({ cloudId: c, token: t })))(cloudId, userToken);
        try {
          if (path === '/rovo/propose') return send(res, 200, await d.rovo.propose(cloudId, issueKey, request, jira));
          if (path === '/rovo/explain') return send(res, 200, await d.rovo.explain(cloudId, issueKey, jira));
          if (path === '/rovo/check') return send(res, 200, await d.rovo.checkNow(cloudId, issueKey, jira));
          if (path === '/rovo/broken') return send(res, 200, await d.rovo.broken(cloudId, jira));
        } catch (e) {
          if (e instanceof NotVisible) return send(res, 200, { answer: e.message });
          throw e;
        }
        return send(res, 404, { error: 'not found' });
      }

      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof FitError) return send(res, 401, { error: 'unauthorized' });
      if (e instanceof Forbidden) { log(`forbidden: ${e.message}`); return send(res, 403, { error: 'forbidden' }); }
      if (e instanceof BadRequest) return send(res, 400, { error: e.message });
      log(`request failed ${path}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      return send(res, 500, { error: 'internal' });
    }
  });
  server.on('close', unsubscribe);
  return server;
}
