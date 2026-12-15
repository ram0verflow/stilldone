import { execFile } from 'node:child_process';
import pg from 'pg';
import { describe, satisfies } from './expect.js';
import type { AttestationCheck, Check, ChildrenCheck, Evidence, ExecCheck, HttpCheck, SqlCheck } from './types.js';

/** A child work item as a roll-up sees it. */
export interface ChildItem {
  key: string;
  /** In a done status category in Jira. */
  done: boolean;
  /** The state of the outcome Still Done tracks for it, if any. */
  outcome?: 'holding' | 'not_yet' | 'broken' | 'unknown';
}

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
  /**
   * A work item's children in Jira. Throws TargetUnavailable when Jira can't
   * be asked right now (no fresh token yet, Jira down).
   */
  children?(issueKey: string): Promise<ChildItem[]>;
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
    case 'sql': return runSql(check, t);
    case 'exec': return runExec(check, t);
    case 'attestation': return Promise.resolve(runAttestation(check, now));
    case 'children': return runChildren(check, t);
  }
}

function expectedText(check: Check): string {
  switch (check.kind) {
    case 'http': return httpExpected(check);
    case 'sql': return describe(check.expect);
    case 'exec': return execExpected(check);
    case 'attestation': return `signed within the last ${check.validForDays} days`;
    case 'children': return childrenExpected(check);
  }
}

function childrenExpected(c: ChildrenCheck): string {
  return c.require === 'done' ? 'at least 1 child item, all done' : 'every tracked child outcome holds';
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Counts only, never keys: see ChildrenCheck. */
async function runChildren(c: ChildrenCheck, t: TargetResolver): Promise<Partial> {
  if (!t.children) throw new TargetUnavailable('Jira is not connected');
  const kids = await t.children(c.issueKey);
  const expected = childrenExpected(c);
  if (c.require === 'done') {
    const open = kids.filter((k) => !k.done).length;
    if (!kids.length) return { ok: false, observed: 'no child items', expected };
    return { ok: open === 0, observed: `${kids.length - open} of ${plural(kids.length, 'child item')} done`, expected };
  }
  const tracked = kids.filter((k) => k.outcome && k.outcome !== 'unknown');
  if (!tracked.length) return { ok: true, observed: 'no child outcomes tracked', expected };
  const broken = tracked.filter((k) => k.outcome === 'broken').length;
  const notYet = tracked.filter((k) => k.outcome === 'not_yet').length;
  const parts = [`${tracked.length - broken - notYet} of ${plural(tracked.length, 'tracked child outcome')} hold`];
  if (broken) parts.push(`${broken} broken`);
  if (notYet) parts.push(`${notYet} not true yet`);
  return { ok: broken + notYet === 0, observed: parts.join(', '), expected };
}

function httpExpected(c: HttpCheck): string {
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
