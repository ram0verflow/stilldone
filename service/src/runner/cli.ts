// The private-network runner. Run it next to your own database and app:
//
//   STILLDONE_URL=https://16-4-107-130.sslip.io \
//   RUNNER_DB_URL=postgres://readonly@db.internal/shop \
//   RUNNER_APP_URL=http://app.internal:8080 \
//   npm run runner
//
// It prints a code; enter it in any work item's Still Done panel under
// "Connect a coding agent". From then on Still Done's database and app checks
// for your site run here, read-only, and only the evidence leaves your network.
// It only connects out, so nothing needs to be opened to the internet.
import pg from 'pg';
import { readFacts } from '../agent/facts.js';
import { runCheck, TargetUnavailable, type TargetResolver } from '../contract/runners.js';
import type { Check } from '../contract/types.js';

export interface RunnerConfig {
  service: string;
  name: string;
  /** Postgres connection strings by target name; use a role that can only read. */
  db: Record<string, string>;
  /** App base URLs by target name. */
  app: Record<string, string>;
}

export function configFromEnv(env = process.env): RunnerConfig {
  const service = env.STILLDONE_URL ?? '';
  if (!/^https:\/\//.test(service) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(service)) {
    throw new Error('Set STILLDONE_URL to the Still Done service, e.g. https://16-4-107-130.sslip.io');
  }
  const db: Record<string, string> = {};
  const app: Record<string, string> = {};
  if (env.RUNNER_DB_URL) db.db = env.RUNNER_DB_URL;
  if (env.RUNNER_APP_URL) app.app = env.RUNNER_APP_URL;
  if (!Object.keys(db).length && !Object.keys(app).length) throw new Error('Set RUNNER_DB_URL and/or RUNNER_APP_URL.');
  return { service: service.replace(/\/$/, ''), name: env.RUNNER_NAME ?? 'private runner', db, app };
}

/** Where checks run: only the targets this runner was configured with. */
export function localTargets(cfg: RunnerConfig): TargetResolver {
  return {
    httpBase: (t) => cfg.app[t] ?? unavailable(`no app target "${t}" on this runner`),
    pgConfig: (t) => {
      const url = cfg.db[t] ?? unavailable(`no database target "${t}" on this runner`);
      // Every session starts read-only too, on top of the READ ONLY transaction runSql opens.
      return { connectionString: url, options: '-c default_transaction_read_only=on' } as pg.ClientConfig;
    },
    container: () => unavailable('runners never run commands'),
  };
}

function unavailable(why: string): never { throw new TargetUnavailable(why); }

/** Only read-only HTTP and SQL against this runner's own targets. */
export function allowed(check: Check): boolean {
  return check.kind === 'http' || check.kind === 'sql';
}

type Fetch = typeof fetch;

export class Runner {
  private token = '';
  private stopped = false;
  constructor(private cfg: RunnerConfig, private f: Fetch = fetch, private out: (l: string) => void = console.log) {}

  private async post(path: string, body: unknown, timeoutMs = 40_000): Promise<{ status: number; json: any }> {
    const res = await this.f(`${this.cfg.service}${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }

  async facts() {
    const t = localTargets(this.cfg);
    if (this.cfg.db.db) return readFacts(t);
    return { tables: [], routes: ['/health'], backups: false };
  }

  async hello(): Promise<string> {
    const r = await this.post('/runner/hello', { name: this.cfg.name, facts: await this.facts() });
    if (r.status !== 200 || !r.json.token) throw new Error(r.json.error ?? `hello failed (${r.status})`);
    this.token = r.json.token;
    return r.json.code as string;
  }

  /** One poll: runs at most one job. Returns the status the service gave. */
  async once(facts?: unknown): Promise<string> {
    const r = await this.post('/runner/next', facts ? { facts } : {});
    if (r.status === 401) return 'unknown';
    const s = r.json.status as string;
    if (s !== 'job') return s;
    const { id, check } = r.json.job as { id: string; check: Check };
    const evidence = allowed(check)
      ? await runCheck(check, localTargets(this.cfg))
      : { checkId: check.id, ok: false, observed: 'refused', expected: '', error: 'runners only run HTTP and SQL checks', inconclusive: true };
    this.out(`${new Date().toISOString()} ${check.title}: ${evidence.inconclusive ? 'could not check' : evidence.ok ? 'ok' : 'FAILED'} (${evidence.observed})`);
    await this.post('/runner/result', { jobId: id, evidence });
    return 'job';
  }

  stop(): void { this.stopped = true; }

  async loop(): Promise<void> {
    let code = await this.hello();
    this.out(`\n  Pairing code: ${code}\n  Enter it in a Jira work item's Still Done panel, under "Connect a coding agent". It expires in 10 minutes.\n`);
    let paired = false;
    let refreshed = Date.now();
    while (!this.stopped) {
      try {
        // Every ten minutes the poll also carries fresh facts (tables, row counts) for new drafts.
        const fresh = paired && Date.now() - refreshed > 10 * 60_000;
        if (fresh) refreshed = Date.now();
        const s = await this.once(fresh ? await this.facts() : undefined);
        if (s === 'unknown') {
          // The service restarted or the code expired: start over with a new code.
          code = await this.hello(); paired = false;
          this.out(`\n  New pairing code: ${code}\n`);
        } else if (s === 'unpaired') {
          await sleep(2000);
        } else if (!paired) { paired = true; this.out('  Paired. Waiting for checks.'); }
      } catch (e) {
        this.out(`  Can't reach Still Done (${(e as Error).message}); retrying.`);
        await sleep(5000);
      }
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = new Runner(configFromEnv());
  process.on('SIGINT', () => { r.stop(); process.exit(0); });
  r.loop().catch((e) => { console.error(e.message); process.exit(1); });
}
