// Private-network runners: a small agent a team runs next to its own database
// and services. It only ever connects out, over HTTPS, so nothing inside the
// team's network has to be reachable from the internet. It runs the same
// check engine as the service, against private targets, and reports evidence.
//
// Pairing works like the coding agents': the runner gets a one-time code and a
// person signed in to Jira enters it in the Still Done panel. The runner's
// token lives only in its own memory and in this process; a restart on either
// side means pairing again. Runners run read-only HTTP and SQL checks, never
// commands.
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import type { SandboxFacts } from '../agent/drafter.js';
import type { Check, Evidence } from '../contract/types.js';

export const RUNNER_LIMITS = {
  runners: 200,
  unpairedMs: 15 * 60_000,
  codeMs: 10 * 60_000,
  /** A runner not heard from for this long counts as gone: its checks are inconclusive. */
  aliveMs: 90_000,
  longPollMs: 25_000,
  jobWaitMs: 45_000,
  queuePerSite: 50,
  failedPairs: 10,
  failedWindowMs: 10 * 60_000,
} as const;

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

interface Job { id: string; check: Check; resolve: (e: Evidence | undefined) => void; timer: ReturnType<typeof setTimeout> }
interface Runner {
  id: string;
  tokenHash: Buffer;
  name: string;
  facts: SandboxFacts;
  siteId?: string;
  code?: string;
  codeExpires?: number;
  createdAt: number;
  lastSeen: number;
  queue: Job[];
  waiter?: (job: Job | undefined) => void;
}

/** The parts of a check a runner may receive: read-only HTTP and SQL against its own targets. */
export function forRunner(check: Check): Check | undefined {
  if ((check.kind !== 'http' && check.kind !== 'sql') || !check.target.startsWith('runner:')) return undefined;
  return { ...check, target: check.target.slice('runner:'.length) } as Check;
}

const hash = (t: string) => createHash('sha256').update(t).digest();

export class RunnerHub {
  private runners = new Map<string, Runner>();
  private codes = new Map<string, string>();
  private failures = new Map<string, number[]>();
  private now: () => number;

  constructor(o: { now?: () => number } = {}) { this.now = o.now ?? (() => Date.now()); }

  /** A runner starts up: it gets a token (kept in its memory) and a pairing code (shown to its operator). */
  hello(name: string, facts: SandboxFacts): { token: string; code: string } | { error: string } {
    this.expire();
    if (this.runners.size >= RUNNER_LIMITS.runners) return { error: 'Too many runners connected; try again later.' };
    const token = randomBytes(32).toString('base64url');
    let code = '';
    do { code = [...randomBytes(6)].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join(''); } while (this.codes.has(code));
    const r: Runner = {
      id: randomUUID(), tokenHash: hash(token), name: cleanName(name), facts: cleanFacts(facts),
      code, codeExpires: this.now() + RUNNER_LIMITS.codeMs, createdAt: this.now(), lastSeen: this.now(), queue: [],
    };
    this.runners.set(r.id, r); this.codes.set(code, r.id);
    return { token: `${r.id}.${token}`, code: `${code.slice(0, 3)}-${code.slice(3)}` };
  }

  /** Whether a code belongs to a runner waiting to be paired. */
  hasCode(code: string): boolean {
    return this.codes.has(code.toUpperCase().replace(/[^A-Z0-9]/g, ''));
  }

  /** A person in Jira entered the runner's code: the runner now works for their site. */
  approve(code: string, siteId: string): { ok: true; name: string } | { ok: false; error: string } {
    this.expire();
    const recent = (this.failures.get(siteId) ?? []).filter((t) => this.now() - t < RUNNER_LIMITS.failedWindowMs);
    if (recent.length >= RUNNER_LIMITS.failedPairs) return { ok: false, error: 'Too many wrong codes. Wait a few minutes.' };
    const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const id = this.codes.get(norm);
    const r = id ? this.runners.get(id) : undefined;
    if (!r || !r.codeExpires || r.codeExpires < this.now()) {
      this.failures.set(siteId, [...recent, this.now()]);
      return { ok: false, error: 'That code is unknown or expired.' };
    }
    // One runner per site: a new one replaces the old.
    for (const other of [...this.runners.values()]) if (other.siteId === siteId && other.id !== r.id) this.drop(other);
    r.siteId = siteId; this.codes.delete(norm); delete r.code; delete r.codeExpires;
    return { ok: true, name: r.name };
  }

  private auth(bearer: string | undefined): Runner | undefined {
    const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,})$/.exec(bearer ?? '');
    const r = m ? this.runners.get(m[1]!) : undefined;
    if (!r) return undefined;
    const got = hash(m![2]!);
    return got.length === r.tokenHash.length && timingSafeEqual(got, r.tokenHash) ? r : undefined;
  }

  /** The runner asks for work (long poll). Returns undefined after a quiet wait. */
  async next(bearer: string | undefined, facts?: SandboxFacts): Promise<{ status: 'job'; job: { id: string; check: Check } } | { status: 'idle' | 'unpaired' } | { status: 'unknown' }> {
    const r = this.auth(bearer);
    if (!r) return { status: 'unknown' };
    r.lastSeen = this.now();
    if (facts) r.facts = cleanFacts(facts);
    if (!r.siteId) return { status: 'unpaired' };
    const ready = r.queue.shift();
    if (ready) return { status: 'job', job: { id: ready.id, check: ready.check } };
    const job = await new Promise<Job | undefined>((resolve) => {
      r.waiter?.(undefined);
      r.waiter = resolve;
      setTimeout(() => { if (r.waiter === resolve) { r.waiter = undefined; resolve(undefined); } }, RUNNER_LIMITS.longPollMs).unref?.();
    });
    r.lastSeen = this.now();
    return job ? { status: 'job', job: { id: job.id, check: job.check } } : { status: 'idle' };
  }

  /** The runner reports a job's evidence. */
  result(bearer: string | undefined, jobId: string, e: Partial<Evidence>): boolean {
    const r = this.auth(bearer);
    if (!r) return false;
    r.lastSeen = this.now();
    const job = this.inflight.get(jobId);
    if (!job || job.runnerId !== r.id) return false;
    this.inflight.delete(jobId);
    clearTimeout(job.job.timer);
    job.job.resolve(cleanEvidence(job.job.check, e));
    return true;
  }

  private inflight = new Map<string, { runnerId: string; job: Job }>();

  /** Runs one check on the site's runner. Undefined means no runner answered: the check can't tell. */
  run(siteId: string, check: Check): Promise<Evidence | undefined> {
    const r = this.live(siteId);
    const sendable = forRunner(check);
    if (!r || !sendable || r.queue.length >= RUNNER_LIMITS.queuePerSite) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const job: Job = { id: randomUUID(), check: { ...sendable, id: check.id }, resolve, timer: setTimeout(() => {
        this.inflight.delete(job.id);
        r.queue = r.queue.filter((j) => j !== job);
        resolve(undefined);
      }, RUNNER_LIMITS.jobWaitMs) };
      job.timer.unref?.();
      this.inflight.set(job.id, { runnerId: r.id, job });
      if (r.waiter) { const w = r.waiter; r.waiter = undefined; w(job); } else r.queue.push(job);
    });
  }

  private live(siteId: string): Runner | undefined {
    this.expire();
    return [...this.runners.values()].find((r) => r.siteId === siteId && this.now() - r.lastSeen < RUNNER_LIMITS.aliveMs);
  }

  /** What the site's runner reported about its private systems, if one is connected. */
  facts(siteId: string): SandboxFacts | undefined {
    const r = this.live(siteId);
    return r ? { ...r.facts, via: 'runner' } : undefined;
  }

  /** For the panel. */
  status(siteId: string): { name: string; lastSeenSec: number; tables: number; pgMajor?: number } | undefined {
    const r = [...this.runners.values()].find((x) => x.siteId === siteId);
    if (!r) return undefined;
    return { name: r.name, lastSeenSec: Math.round((this.now() - r.lastSeen) / 1000), tables: r.facts.tables.length, ...(r.facts.pgMajor ? { pgMajor: r.facts.pgMajor } : {}) };
  }

  unpairSite(siteId: string): number {
    let n = 0;
    for (const r of [...this.runners.values()]) if (r.siteId === siteId) { this.drop(r); n++; }
    return n;
  }

  private drop(r: Runner): void {
    if (r.code) this.codes.delete(r.code);
    for (const j of r.queue) { clearTimeout(j.timer); j.resolve(undefined); }
    for (const [id, f] of [...this.inflight]) if (f.runnerId === r.id) { clearTimeout(f.job.timer); f.job.resolve(undefined); this.inflight.delete(id); }
    r.waiter?.(undefined);
    this.runners.delete(r.id);
  }

  private expire(): void {
    const t = this.now();
    for (const r of [...this.runners.values()]) {
      if (!r.siteId && t - r.createdAt > RUNNER_LIMITS.unpairedMs) this.drop(r);
      else if (r.siteId && t - r.lastSeen > 24 * 60 * 60_000) this.drop(r);
    }
  }
}

function cleanName(n: string): string {
  return String(n ?? '').replace(/[^\w .-]/g, '').trim().slice(0, 40) || 'runner';
}

const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const ROUTE = /^\/(?!\/)[A-Za-z0-9._~\/-]{0,100}$/;
function cleanFacts(f: Partial<SandboxFacts> | undefined): SandboxFacts {
  const tables = Array.isArray(f?.tables) ? f!.tables.filter((t): t is string => typeof t === 'string' && IDENT.test(t)).slice(0, 50) : [];
  const routes = Array.isArray(f?.routes) ? f!.routes.filter((r): r is string => typeof r === 'string' && ROUTE.test(r)).slice(0, 30) : [];
  const rowCounts: Record<string, number> = {};
  for (const t of tables) { const n = Number(f?.rowCounts?.[t]); if (Number.isFinite(n) && n >= 0) rowCounts[t] = Math.floor(n); }
  const pg = Number(f?.pgMajor);
  // No backups: runners don't run commands, so a restore check can't be offered.
  return { tables, routes, backups: false, rowCounts, ...(pg >= 9 && pg <= 40 ? { pgMajor: pg } : {}) };
}

function cleanEvidence(check: Check, e: Partial<Evidence>): Evidence {
  const s = (x: unknown, n = 300) => String(x ?? '').slice(0, n);
  return {
    checkId: check.id, ok: e.ok === true, observed: s(e.observed) || 'no answer', expected: s(e.expected),
    ...(e.error ? { error: s(e.error) } : {}), ...(e.inconclusive === true ? { inconclusive: true } : {}),
    at: new Date().toISOString(), ms: Math.max(0, Math.min(600_000, Number(e.ms) || 0)),
  };
}
