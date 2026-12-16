import { execFile } from 'node:child_process';
import pg from 'pg';
import { describe, satisfies } from './expect.js';
import { fetchPublic } from './public.js';
import type { AttestationCheck, Check, Evidence, ExecCheck, HttpCheck, JiraCheck, SqlCheck, UrlCheck } from './types.js';

/**
 * Where a check's `target` lives. Sandboxes implement this per Jira site.
 * Each method throws TargetUnavailable when the sandbox itself is missing,
 * which makes the evidence inconclusive instead of a failed outcome.
 */
export interface TargetResolver {
  httpBase(target: string): string;
  /** Must connect as a read-only role: checks never change what they check. */
  pgConfig(target: string): pg.ClientConfig;
  container(target: string): string;
  /** Jira as the app sees it. Throws TargetUnavailable while no fresh token is at hand. */
  jira?(): JiraView;
  /** The state of another work item's active contract on the same site, for roll-up. */
  outcomeOf?(issueKey: string): string | undefined;
  /** Fetches a public address; tests stand in for the internet here. */
  fetchPublic?: typeof fetchPublic;
  /**
   * Runs a check whose target is `runner:<name>` on the site's private-network
   * runner (runner/hub.ts). Undefined means no runner answered.
   */
  remote?(check: Check): Promise<Evidence | undefined>;
}

/** What Jira checks read. */
export interface JiraView {
  children(issueKey: string): Promise<{ key: string; status: string; done: boolean }[]>;
  openLinkedBugs(issueKey: string): Promise<{ key: string; status: string }[]>;
}

/** The thing to check against doesn't exist right now (no sandbox, Docker down). */
export class TargetUnavailable extends Error {}

const DEFAULT_TIMEOUT_MS = 10_000;
/** How much of an HTTP body is read; checks only need the start of it. */
const MAX_BODY_BYTES = 64 * 1024;
/** A path inside the target: no scheme, no host, no `//` that would switch host. */
const SAFE_PATH = /^\/(?!\/)[A-Za-z0-9._~\/-]{0,200}$/;
/** Docker said the daemon or the container isn't there: not the outcome's fault. */
const DOCKER_UNAVAILABLE = /Cannot connect to the Docker daemon|No such container|is not running|is paused/i;

export async function runCheck(check: Check, targets: TargetResolver, now = new Date()): Promise<Evidence> {
  const started = performance.now();
  const base = { checkId: check.id, at: now.toISOString() };
  try {
    if ((check.kind === 'http' || check.kind === 'sql') && check.target.startsWith('runner:')) {
      const e = await targets.remote?.(check);
      if (!e) throw new TargetUnavailable('no private runner answered for this site');
      return { ...e, checkId: check.id, at: base.at };
    }
    const r = await dispatch(check, targets, now);
    return { ...base, ...r, ms: Math.round(performance.now() - started) };
  } catch (err) {
    const e: Evidence = {
      ...base,
      ok: false,
      observed: err instanceof TargetUnavailable ? 'could not check' : 'no answer',
      expected: expectedText(check),
      error: errorText(err),
      ms: Math.round(performance.now() - started),
    };
    if (err instanceof TargetUnavailable) e.inconclusive = true;
    return e;
  }
}

type Partial = Pick<Evidence, 'ok' | 'observed' | 'expected'> & { error?: string; inconclusive?: boolean };

function dispatch(check: Check, t: TargetResolver, now: Date): Promise<Partial> {
  switch (check.kind) {
    case 'http': return runHttp(check, t);
    case 'url': return runUrl(check, t);
    case 'sql': return runSql(check, t);
    case 'exec': return runExec(check, t);
    case 'attestation': return Promise.resolve(runAttestation(check, now));
    case 'jira': return runJira(check, t);
  }
}

function expectedText(check: Check): string {
  switch (check.kind) {
    case 'http': return httpExpected(check);
    case 'url': return httpExpected(check);
    case 'sql': return describe(check.expect);
    case 'exec': return execExpected(check);
    case 'attestation': return `signed within the last ${check.validForDays} days`;
    case 'jira': return jiraExpected(check);
  }
}

function httpExpected(c: HttpCheck | UrlCheck): string {
  const parts = [`HTTP ${c.expectStatus ?? 200}`];
  if (c.bodyIncludes) parts.push(`body has "${c.bodyIncludes}"`);
  if (c.maxLatencyMs) parts.push(`≤ ${c.maxLatencyMs} ms`);
  return parts.join(', ');
}

/** Joins a target's base URL and a check's path, refusing anything that leaves the target. */
export function targetUrl(base: string, path: string): string {
  if (!SAFE_PATH.test(path)) throw new Error(`refused path ${JSON.stringify(path.slice(0, 80))}: must be a plain path like /health`);
  const b = new URL(base);
  const url = new URL(`${b.origin}${path}`);
  if (url.origin !== b.origin) throw new Error('refused path: it points at another host');
  return url.toString();
}

/** Reads at most `max` bytes of a response body, then stops the download. */
async function readCapped(res: Response, max = MAX_BODY_BYTES): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, max).toString('utf8');
}

async function runHttp(c: HttpCheck, t: TargetResolver): Promise<Partial> {
  const url = targetUrl(t.httpBase(c.target), c.path);
  const t0 = performance.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(c.timeoutMs ?? DEFAULT_TIMEOUT_MS), redirect: 'manual' });
  const body = await readCapped(res);
  const latency = Math.round(performance.now() - t0);
  const statusOk = res.status === (c.expectStatus ?? 200);
  const bodyOk = !c.bodyIncludes || body.includes(c.bodyIncludes);
  const fastOk = !c.maxLatencyMs || latency <= c.maxLatencyMs;
  const observed = [`HTTP ${res.status}`];
  if (c.bodyIncludes) observed.push(bodyOk ? `body has "${c.bodyIncludes}"` : `body lacks "${c.bodyIncludes}"`);
  if (c.maxLatencyMs) observed.push(`${latency} ms`);
  return { ok: statusOk && bodyOk && fastOk, observed: observed.join(', '), expected: httpExpected(c) };
}

async function runUrl(c: UrlCheck, t: TargetResolver): Promise<Partial> {
  const res = await (t.fetchPublic ?? fetchPublic)(c.url, c.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const statusOk = res.status === (c.expectStatus ?? 200);
  const bodyOk = !c.bodyIncludes || res.body.includes(c.bodyIncludes);
  const fastOk = !c.maxLatencyMs || res.ms <= c.maxLatencyMs;
  const observed = [`HTTP ${res.status}`];
  if (res.location && res.status >= 300 && res.status < 400) observed.push(`redirects to ${clip(res.location, 80)} (not followed)`);
  if (c.bodyIncludes) observed.push(bodyOk ? `body has "${c.bodyIncludes}"` : `body lacks "${c.bodyIncludes}"`);
  if (c.maxLatencyMs) observed.push(`${res.ms} ms`);
  return { ok: statusOk && bodyOk && fastOk, observed: observed.join(', '), expected: httpExpected(c) };
}

async function runSql(c: SqlCheck, t: TargetResolver): Promise<Partial> {
  const timeout = c.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = new pg.Client({
    ...t.pgConfig(c.target),
    connectionTimeoutMillis: timeout,
    statement_timeout: timeout,
    query_timeout: timeout,
  });
  await client.connect();
  try {
    // Read-only three ways: the role can only read, the transaction is READ
    // ONLY, and the extended protocol runs exactly one statement, so
    // "select 1; commit; drop table x" is an error, not a way out.
    await client.query('BEGIN READ ONLY');
    const res = await client.query({ text: c.query, rowMode: 'array', queryMode: 'extended' } as pg.QueryConfig);
    await client.query('ROLLBACK');
    const first = res.rows[0]?.[0];
    const observed = first === undefined ? 'no rows' : String(first);
    return { ok: first !== undefined && satisfies(first, c.expect), observed, expected: describe(c.expect) };
  } finally {
    await client.end().catch(() => {});
  }
}

function execExpected(c: ExecCheck): string {
  const parts = [`exit ${c.expectExit ?? 0}`];
  if (c.stdout) parts.push(`output ${describe(c.stdout)}`);
  return parts.join(', ');
}

function runExec(c: ExecCheck, t: TargetResolver): Promise<Partial> {
  const timeout = c.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const container = t.container(c.target);
  // The time limit runs inside the container too, so a hung command is
  // killed there instead of piling up after the docker client gives up.
  const secs = String(Math.max(1, Math.ceil(timeout / 1000)));
  return new Promise((resolve) => {
    execFile('docker', ['exec', container, 'timeout', '-s', 'KILL', secs, ...c.cmd], { timeout: timeout + 5_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      if (code !== 0 && DOCKER_UNAVAILABLE.test(stderr)) {
        resolve({ ok: false, observed: 'could not check', expected: execExpected(c), error: clip(stderr.trim()), inconclusive: true });
        return;
      }
      const out = stdout.trim();
      const exitOk = code === (c.expectExit ?? 0);
      const outOk = !c.stdout || satisfies(out, c.stdout);
      const observed = [`exit ${code}`];
      if (c.stdout) observed.push(`output "${clip(out)}"`);
      const r: Partial = { ok: exitOk && outOk, observed: observed.join(', '), expected: execExpected(c) };
      if (code === 137) r.error = `timed out after ${secs} s`;
      else if (!exitOk && stderr.trim()) r.error = clip(stderr.trim());
      resolve(r);
    });
  });
}

function runAttestation(c: AttestationCheck, now: Date): Partial {
  const expected = `signed within the last ${c.validForDays} days`;
  if (!c.signedAt || !c.signedBy) return { ok: false, observed: 'not signed', expected };
  const ageDays = (now.getTime() - new Date(c.signedAt).getTime()) / 86_400_000;
  // Who signed is on the contract (approvedBy); a raw account id reads badly in a comment.
  const days = Math.floor(ageDays);
  const observed = `signed ${days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`}`;
  return { ok: ageDays <= c.validForDays, observed, expected };
}

function jiraExpected(c: JiraCheck): string {
  return c.probe === 'children-done' ? 'every child done, and its own outcome holding' : 'no open linked bugs';
}

const OUTCOME_WORDS: Record<string, string> = { broken: 'broken', suspect: 'failing', repairing: 'being repaired', not_yet: 'not true yet' };

async function runJira(c: JiraCheck, t: TargetResolver): Promise<Partial> {
  if (!t.jira) throw new TargetUnavailable('Jira is not reachable from here');
  const jira = t.jira();
  const list = (xs: string[]) => `${xs.slice(0, 5).join(', ')}${xs.length > 5 ? ` and ${xs.length - 5} more` : ''}`;
  if (c.probe === 'no-open-linked-bugs') {
    const bugs = await jira.openLinkedBugs(c.issueKey);
    return { ok: !bugs.length, observed: bugs.length ? `${bugs.length} open: ${list(bugs.map((b) => `${b.key} (${b.status})`))}` : 'no open linked bugs', expected: jiraExpected(c) };
  }
  const kids = await jira.children(c.issueKey);
  if (!kids.length) return { ok: false, observed: `${c.issueKey} has no child work items`, expected: jiraExpected(c) };
  const open = kids.filter((k) => !k.done).map((k) => `${k.key} (${k.status})`);
  // The roll-up: a child that is Done in Jira but whose own outcome stopped
  // holding doesn't count as done.
  const notHolding = kids.filter((k) => k.done).flatMap((k) => {
    const s = t.outcomeOf?.(k.key);
    return s && OUTCOME_WORDS[s] ? [`${k.key} (outcome ${OUTCOME_WORDS[s]})`] : [];
  });
  const done = kids.length - open.length - notHolding.length;
  const parts = [`${done} of ${kids.length} children done`];
  if (open.length) parts.push(`open: ${list(open)}`);
  if (notHolding.length) parts.push(`done but not holding: ${list(notHolding)}`);
  return { ok: !open.length && !notHolding.length, observed: parts.join('; '), expected: jiraExpected(c) };
}

function clip(s: string, n = 200): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const detail = cause instanceof Error ? `: ${cause.message}` : '';
    return clip(`${err.message}${detail}`);
  }
  return clip(String(err));
}
