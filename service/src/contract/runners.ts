import { execFile } from 'node:child_process';
import pg from 'pg';
import { describe, satisfies } from './expect.js';
import type { AttestationCheck, Check, Evidence, ExecCheck, HttpCheck, SqlCheck } from './types.js';

/** Where a check's `target` lives. Sandboxes implement this per Jira site. */
export interface TargetResolver {
  httpBase(target: string): string;
  pgConfig(target: string): pg.ClientConfig;
  container(target: string): string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

export async function runCheck(check: Check, targets: TargetResolver, now = new Date()): Promise<Evidence> {
  const started = performance.now();
  const base = { checkId: check.id, at: now.toISOString() };
  try {
    const r = await dispatch(check, targets, now);
    return { ...base, ...r, ms: Math.round(performance.now() - started) };
  } catch (err) {
    return {
      ...base,
      ok: false,
      observed: 'no answer',
      expected: expectedText(check),
      error: errorText(err),
      ms: Math.round(performance.now() - started),
    };
  }
}

type Partial = Pick<Evidence, 'ok' | 'observed' | 'expected'> & { error?: string };

function dispatch(check: Check, t: TargetResolver, now: Date): Promise<Partial> {
  switch (check.kind) {
    case 'http': return runHttp(check, t);
    case 'sql': return runSql(check, t);
    case 'exec': return runExec(check, t);
    case 'attestation': return Promise.resolve(runAttestation(check, now));
  }
}

function expectedText(check: Check): string {
  switch (check.kind) {
    case 'http': return httpExpected(check);
    case 'sql': return describe(check.expect);
    case 'exec': return execExpected(check);
    case 'attestation': return `signed within the last ${check.validForDays} days`;
  }
}

function httpExpected(c: HttpCheck): string {
  const parts = [`HTTP ${c.expectStatus ?? 200}`];
  if (c.bodyIncludes) parts.push(`body has "${c.bodyIncludes}"`);
  if (c.maxLatencyMs) parts.push(`≤ ${c.maxLatencyMs} ms`);
  return parts.join(', ');
}

async function runHttp(c: HttpCheck, t: TargetResolver): Promise<Partial> {
  const url = new URL(c.path, t.httpBase(c.target)).toString();
  const t0 = performance.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(c.timeoutMs ?? DEFAULT_TIMEOUT_MS), redirect: 'manual' });
  const body = await res.text();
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
    // Read-only: a check must never change what it checks.
    await client.query('BEGIN READ ONLY');
    const res = await client.query({ text: c.query, rowMode: 'array' });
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
  return new Promise((resolve) => {
    execFile('docker', ['exec', t.container(c.target), ...c.cmd], { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      const out = stdout.trim();
      const exitOk = code === (c.expectExit ?? 0);
      const outOk = !c.stdout || satisfies(out, c.stdout);
      const observed = [`exit ${code}`];
      if (c.stdout) observed.push(`output "${clip(out)}"`);
      const r: Partial = { ok: exitOk && outOk, observed: observed.join(', '), expected: execExpected(c) };
      if (!exitOk && stderr.trim()) r.error = clip(stderr.trim());
      resolve(r);
    });
  });
}

function runAttestation(c: AttestationCheck, now: Date): Partial {
  const expected = `signed within the last ${c.validForDays} days`;
  if (!c.signedAt || !c.signedBy) return { ok: false, observed: 'not signed', expected };
  const ageDays = (now.getTime() - new Date(c.signedAt).getTime()) / 86_400_000;
  const observed = `signed by ${c.signedBy} ${Math.floor(ageDays)} days ago`;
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
