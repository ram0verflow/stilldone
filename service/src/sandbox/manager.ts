// One isolated sandbox per Jira site: a Postgres "db" and a small "app" on an
// internal Docker network with no route out. Judges break things in it; the
// reconciler notices. Sandboxes expire and are wiped.
//
// Isolation, in layers:
// - an `--internal` network per site (no route out, none to other sites), on
//   a bridge named sdb<hash> so the host firewall (scripts/sandbox-firewall.sh)
//   can drop anything a sandbox sends to the host itself;
// - every container runs as uid 70 with all capabilities dropped, no privilege
//   gain, a read-only root, and memory/CPU/pid caps;
// - gVisor (SANDBOX_RUNTIME=runsc) on the public host; the free-form console
//   is off unless it runs under gVisor.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TargetUnavailable, type TargetResolver } from '../contract/runners.js';
import { KeyedLock } from '../util/lock.js';

/** The scripts in the repo. Containers mount `binDir`, which defaults to this. */
export const BIN_DIR = fileURLToPath(new URL('../../sandbox/bin', import.meta.url));
/** The postgres user in the alpine images. */
const PG_UID = '70';
const PGDATA = '/var/lib/postgresql/data/pgdata';
const LABEL = 'stilldone.key';

export interface SandboxOptions {
  /** Image the database starts on. Postgres 14 by default, so "upgrade to 16" is real work. */
  image?: string;
  /** Image the upgrade-db action moves the database to. */
  upgradeImage?: string;
  /** A sandbox is wiped this long after its site last used it. */
  ttlMs?: number;
  memory?: string;
  cpus?: string;
  /** Container runtime, e.g. "runsc" for gVisor on the public host. Empty uses Docker's default. */
  runtime?: string;
  /** At most this many sandboxes exist at once; new sites wait for a free slot. */
  maxSandboxes?: number;
  /**
   * When every slot is taken, the sandbox idle longest is wiped to make room,
   * but only if it has been idle at least this long.
   */
  evictIdleMs?: number;
  /** Told about each sandbox wiped to make room for another site. */
  onEvicted?: (siteId: string) => void;
  /** At most this many sandboxes are created at the same time. */
  maxCreating?: number;
  /**
   * Where containers find the sandbox scripts (mounted at /sandbox/bin). It
   * must outlive deploys: deploy.sh replaces the code directory, and a bind
   * mount of a replaced directory shows up empty in running containers.
   */
  binDir?: string;
  /** Allows the free-form console without gVisor. Only for local tests. */
  allowUnsafeConsole?: boolean;
  /** Remembers when each site last used its sandbox, across restarts. */
  lastUsed?: LastUsedStore;
  docker?: (args: string[], o?: { timeoutMs?: number; input?: string }) => Promise<string>;
  now?: () => number;
}

export interface LastUsedStore {
  get(siteId: string): number | undefined;
  set(siteId: string, at: number): void;
  delete(siteId: string): void;
  all(): { siteId: string; at: number }[];
}

export function memoryLastUsed(): LastUsedStore {
  const m = new Map<string, number>();
  return {
    get: (s) => m.get(s),
    set: (s, at) => { m.set(s, at); },
    delete: (s) => { m.delete(s); },
    all: () => [...m].map(([siteId, at]) => ({ siteId, at })),
  };
}

/** The "break it" menu. Each is a real operation on the judge's own sandbox. */
export const ACTIONS = {
  'stop-db': 'Stop the database',
  'start-db': 'Start the database',
  'stop-app': 'Stop the app',
  'start-app': 'Start the app',
  'pause-db': 'Freeze the database',
  'unpause-db': 'Unfreeze the database',
  'drop-orders': 'Drop the orders table',
  'delete-orders': 'Delete the 100 newest orders',
  'restore-orders': 'Restore missing orders from the latest backup',
  'delete-backup': 'Delete the latest backup',
  'take-backup': 'Take a backup now',
  'revoke-app-login': "Revoke the app user's login",
  'restore-app-login': "Restore the app user's login",
  'read-only-db': 'Make the database read-only',
  'writable-db': 'Make the database writable again',
  'upgrade-db': 'Upgrade the database to Postgres 16',
} as const;
export type ActionName = keyof typeof ACTIONS;

/** The free-form console: real admin access, but only inside the site's own sandbox. */
export type ConsoleKind = 'sql' | 'shell';
export const CONSOLE_LIMITS = { inputChars: 4000, outputChars: 8000, timeoutSec: 30 } as const;

export class CapacityError extends Error {}
export class ConsoleDisabled extends Error {}

export interface ServiceState { state: string; ip: string }
export interface SandboxSnapshot { db: ServiceState; app: ServiceState }

function defaultDocker(args: string[], o: { timeoutMs?: number; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = execFile('docker', args, { timeout: o.timeoutMs ?? 120_000, maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`docker ${args[0]} failed: ${(stderr || err.message).trim().slice(0, 300)}`));
      else resolve(stdout.trim());
    });
    if (o.input !== undefined) p.stdin?.end(o.input);
  });
}

/** Docker object names for a site. Only a hash of the site id, so names don't reveal it. */
export function prefixFor(siteId: string): string {
  return `sd-${hash12(siteId)}`;
}

function hash12(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
}

/** Bridge interface name, at most 15 characters, matched by the host firewall as sdb+. */
export function bridgeFor(siteId: string): string {
  return `sdb${hash12(siteId)}`;
}

/** At most `n` holders at once. */
class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private n: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.n > 0) this.n--;
    else await new Promise<void>((r) => this.waiting.push(r));
    try { return await fn(); } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.n++;
    }
  }
}

export class SandboxManager {
  private o: Required<Omit<SandboxOptions, 'lastUsed'>> & { lastUsed: LastUsedStore };
  private lock = new KeyedLock();
  private creating: Semaphore;

  constructor(o: SandboxOptions = {}) {
    this.o = {
      image: 'mirror.gcr.io/library/postgres:14-alpine',
      upgradeImage: 'mirror.gcr.io/library/postgres:16-alpine',
      // 72 h during judging: a judge who comes back the next day finds the same sandbox.
      ttlMs: Number(process.env.SANDBOX_TTL_HOURS ?? 72) * 60 * 60 * 1000,
      memory: '512m',
      // Half a CPU throttled psql's start-up enough to push the app's /health
      // from ~150 ms to ~500 ms whenever a check touched the database too.
      cpus: '1',
      runtime: process.env.SANDBOX_RUNTIME ?? '',
      // About 120 MB each in use (Postgres ~100, app ~15), so 36 fit in 8 GB.
      maxSandboxes: Number(process.env.MAX_SANDBOXES ?? 36),
      evictIdleMs: 24 * 60 * 60 * 1000,
      onEvicted: () => {},
      maxCreating: 2,
      allowUnsafeConsole: false,
      binDir: BIN_DIR,
      lastUsed: memoryLastUsed(),
      docker: defaultDocker,
      now: () => Date.now(),
      ...o,
    };
    this.creating = new Semaphore(this.o.maxCreating);
  }

  get consoleEnabled(): boolean {
    return this.o.runtime === 'runsc' || this.o.allowUnsafeConsole;
  }

  /** Marks the site's sandbox as used now, so it isn't reaped. */
  touch(siteId: string): void {
    if (this.o.lastUsed.get(siteId) !== undefined) this.o.lastUsed.set(siteId, this.o.now());
  }

  /** Whether a sandbox is known for the site (created and not reaped). */
  has(siteId: string): boolean {
    return this.o.lastUsed.get(siteId) !== undefined;
  }

  /**
   * Creates whatever part of the site's sandbox is missing and marks it used.
   * Never starts a container a judge stopped: Docker's `unless-stopped`
   * restart policy brings back only what was running when Docker went down.
   */
  ensure(siteId: string): Promise<void> {
    return this.lock.run(siteId, async () => {
      const known = this.has(siteId);
      let snap = await this.snapshot(siteId);
      if (snap.db.state !== 'missing' && snap.app.state !== 'missing') {
        snap = await this.heal(siteId, snap);
      }
      if (snap.db.state === 'missing' || snap.app.state === 'missing') {
        if (!known) await this.makeRoom();
        await this.creating.run(() => this.create(siteId, snap));
      }
      await this.linkApp(siteId);
      this.o.lastUsed.set(siteId, this.o.now());
    });
  }

  /** Frees a slot if all are taken: expired sandboxes first, then the one idle longest. */
  async makeRoom(): Promise<void> {
    if (this.o.lastUsed.all().length < this.o.maxSandboxes) return;
    await this.reapExpired();
    if (this.o.lastUsed.all().length < this.o.maxSandboxes) return;
    const idlest = this.o.lastUsed.all().sort((a, b) => a.at - b.at)[0];
    if (idlest && this.o.now() - idlest.at >= this.o.evictIdleMs) {
      await this.remove(idlest.siteId);
      this.o.onEvicted(idlest.siteId);
      return;
    }
    throw new CapacityError('Every sandbox slot is in use right now. Try again in a little while.');
  }

  private async create(siteId: string, snap: SandboxSnapshot): Promise<void> {
    const d = this.o.docker;
    const px = prefixFor(siteId);
    await d(['network', 'create', '--internal', '--label', `${LABEL}=${px}`,
      '-o', `com.docker.network.bridge.name=${bridgeFor(siteId)}`, `${px}-net`]).catch((e: Error) => {
      if (!/already exists/.test(e.message)) throw e;
    });
    if (snap.db.state === 'missing') {
      // After an upgrade the data lives on the newer volume: come back on that version.
      const image = (await this.upgraded(px)) ? this.o.upgradeImage : this.o.image;
      await this.run(`${px}-db`, ['--network-alias', 'db', ...this.dbFlags(siteId, imageMajor(image)), image]);
      await this.waitForDb(px);
      if (!(await this.seeded(px))) {
        await d(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q', '-f', '/sandbox/bin/seed.sql']);
        await d(['exec', `${px}-db`, '/sandbox/bin/backup']);
      }
    }
    if (snap.app.state === 'missing') await this.createApp(siteId);
  }

  /**
   * The app reaches the database as "db". Under gVisor, Docker's embedded DNS
   * doesn't answer inside the container, so the name is pinned to the
   * database's current address in the app's /etc/hosts (--add-host).
   */
  private async createApp(siteId: string, dbIp?: string): Promise<void> {
    const px = prefixFor(siteId);
    const ip = dbIp ?? (await this.snapshot(siteId)).db.ip;
    {
      await this.run(`${px}-app`, ['--network-alias', 'app', ...this.lockedDown(siteId), '--tmpfs', '/tmp:rw,size=16m',
        ...(ip ? ['--add-host', `db:${ip}`] : []),
        // The app serves one request at a time, so a request stuck on a frozen
        // database must give up quickly instead of holding up the next one.
        '-e', 'PGPASSWORD=app', '-e', 'PGCONNECT_TIMEOUT=3', '--entrypoint', 'nc', this.o.image, '-lk', '-p', '8080', '-e', '/sandbox/bin/http-handler']);
    }
  }

  /**
   * Re-creates the app when its pinned "db" address is not the database's
   * address any more (a new database container, or a new address after a
   * restart). The app keeps no state. A judge's stopped app stays stopped.
   */
  private async linkApp(siteId: string): Promise<void> {
    const px = prefixFor(siteId);
    const snap = await this.snapshot(siteId);
    if (snap.db.state !== 'running' || !snap.db.ip || snap.app.state === 'missing') return;
    const hosts = await this.o.docker(['inspect', '-f', '{{join .HostConfig.ExtraHosts " "}}', `${px}-app`], { timeoutMs: 10_000 }).catch(() => '');
    if (hosts.split(/\s+/).includes(`db:${snap.db.ip}`)) return;
    const wasRunning = snap.app.state === 'running';
    await this.o.docker(['rm', '-f', `${px}-app`]);
    await this.createApp(siteId, snap.db.ip);
    if (!wasRunning) await this.o.docker(['stop', '-t', '1', `${px}-app`]);
  }

  /**
   * Replaces a running container whose /sandbox/bin is empty, e.g. one made
   * before the scripts moved to a directory that outlives deploys. Its data
   * is on the named volume. Returns the snapshot to continue from.
   */
  private async heal(siteId: string, snap: SandboxSnapshot): Promise<SandboxSnapshot> {
    const px = prefixFor(siteId);
    const probe = { db: '/sandbox/bin/backup', app: '/sandbox/bin/http-handler' } as const;
    let changed = false;
    for (const name of ['db', 'app'] as const) {
      if (snap[name].state !== 'running') continue;
      const ok = await this.o.docker(['exec', `${px}-${name}`, 'test', '-f', probe[name]], { timeoutMs: 10_000 }).then(() => true, () => false);
      if (ok) continue;
      if (name === 'db') {
        await this.o.docker(['stop', '-t', '10', `${px}-db`]).catch(() => {});
      }
      await this.o.docker(['rm', '-f', `${px}-${name}`]);
      changed = true;
    }
    return changed ? this.snapshot(siteId) : snap;
  }

  /** Whether the database moved to the upgrade version (its volume exists). */
  private async upgraded(px: string): Promise<boolean> {
    const vols = await this.o.docker(['volume', 'ls', '-q', '--filter', `name=^${px}-pg`]).catch(() => '');
    return vols.split('\n').map((x) => x.trim()).includes(`${px}-pg${imageMajor(this.o.upgradeImage)}`);
  }

  /**
   * `docker run -d --name <name>` for a container the snapshot found missing.
   * A container can still hold the name: one left by an older version of the
   * service without our label, or one a timed-out `docker run` was still
   * creating. It is ours (sd-<hash>), and its data lives on the named volume,
   * so it is removed and the run retried once. The image is pulled first with
   * a long timeout, so a slow pull can't time out `docker run` half way.
   */
  private async run(name: string, args: string[]): Promise<void> {
    const d = this.o.docker;
    const image = args.find((a) => a === this.o.image || a === this.o.upgradeImage);
    if (image) await d(['image', 'inspect', image], { timeoutMs: 10_000 }).catch(() => d(['pull', image], { timeoutMs: 600_000 }));
    const go = () => d(['run', '-d', '--name', name, ...args], { timeoutMs: 180_000 });
    try {
      await go();
    } catch (e) {
      if (!/already in use|Conflict/i.test((e as Error).message)) throw e;
      await d(['rm', '-f', name]);
      await go();
    }
  }

  private async seeded(px: string): Promise<boolean> {
    const out = await this.o.docker(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-tAc', "select 1 from pg_database where datname = 'shop'"]).catch(() => '');
    return out.trim() === '1';
  }

  /** Flags every sandbox container gets. */
  private lockedDown(siteId: string): string[] {
    const px = prefixFor(siteId);
    const f = [
      '--network', `${px}-net`, '--label', `${LABEL}=${px}`,
      '--memory', this.o.memory, '--memory-swap', this.o.memory, '--cpus', this.o.cpus, '--pids-limit', '256',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--user', `${PG_UID}:${PG_UID}`,
      '--restart', 'unless-stopped', '-v', `${this.o.binDir}:/sandbox/bin:ro`,
      // Container logs stay small: dozens of sandboxes run for weeks.
      '--log-opt', 'max-size=1m', '--log-opt', 'max-file=2',
    ];
    if (this.o.runtime) f.push('--runtime', this.o.runtime);
    return f;
  }

  /**
   * The database keeps its data (and backups) on a named volume per Postgres
   * major version, so stop/start and Docker restarts keep it.
   */
  private dbFlags(siteId: string, major: number): string[] {
    const px = prefixFor(siteId);
    return [
      ...this.lockedDown(siteId),
      '-v', `${px}-pg${major}:/var/lib/postgresql/data`,
      '--tmpfs', `/var/run/postgresql:rw,size=8m,uid=${PG_UID},gid=${PG_UID}`,
      '--tmpfs', '/tmp:rw,size=32m,mode=1777',
      '-e', 'POSTGRES_PASSWORD=sandbox', '-e', `PGDATA=${PGDATA}`,
    ];
  }

  private async waitForDb(px: string): Promise<void> {
    for (let i = 0, wait = 250; i < 80; i++, wait = Math.min(wait * 1.5, 2000)) {
      // During init the entrypoint runs a temporary server on the socket only;
      // the real server is the one that answers over TCP.
      const ok = await this.o.docker(['exec', `${px}-db`, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'], { timeoutMs: 5000 }).then(() => true, () => false);
      if (ok) return;
      await new Promise((r) => setTimeout(r, wait));
    }
    throw new Error('sandbox database did not start');
  }

  /** The state and address of the site's containers, in two docker calls. */
  async snapshot(siteId: string): Promise<SandboxSnapshot> {
    const px = prefixFor(siteId);
    // By name, not label: a leftover without our label still holds the name.
    const out = await this.o.docker(['ps', '-a', '--filter', `name=${px}-`, '--format', '{{.Names}}\t{{.Label "' + LABEL + '"}}'], { timeoutMs: 10_000 });
    const names: string[] = [];
    for (const line of out.split('\n')) {
      const [name = '', label = ''] = line.trim().split('\t');
      if (name !== `${px}-db` && name !== `${px}-app`) continue;
      // An unlabeled leftover counts as missing; create() replaces it.
      if (label === px) names.push(name);
    }
    const missing: ServiceState = { state: 'missing', ip: '' };
    const snap: SandboxSnapshot = { db: missing, app: missing };
    if (!names.length) return snap;
    const fmt = `{{.Name}} {{.State.Status}} {{with index .NetworkSettings.Networks "${px}-net"}}{{.IPAddress}}{{end}}`;
    const info = await this.o.docker(['inspect', '-f', fmt, ...names], { timeoutMs: 10_000 });
    for (const line of info.split('\n')) {
      const [name = '', state = '', ip = ''] = line.trim().split(/\s+/);
      const s: ServiceState = { state, ip };
      if (name === `/${px}-db`) snap.db = s;
      if (name === `/${px}-app`) snap.app = s;
    }
    return snap;
  }

  /**
   * Where checks for this site run, from a fresh look at its containers.
   * No sandbox, or no Docker, makes checks inconclusive. A container a judge
   * stopped is a real failure, with its state as the reason.
   */
  async targets(siteId: string): Promise<TargetResolver> {
    if (!this.has(siteId)) throw new TargetUnavailable('this site has no sandbox');
    let snap: SandboxSnapshot;
    try {
      snap = await this.snapshot(siteId);
    } catch (e) {
      throw new TargetUnavailable(`Docker is unavailable: ${(e as Error).message}`);
    }
    if (snap.db.state === 'missing' || snap.app.state === 'missing') throw new TargetUnavailable('the sandbox is incomplete');
    const px = prefixFor(siteId);
    const up = (name: 'db' | 'app'): ServiceState => {
      const s = snap[name];
      if (s.state !== 'running' || !s.ip) throw new Error(`${name} is ${s.state === 'exited' ? 'stopped' : s.state}`);
      return s;
    };
    return {
      httpBase: (t) => (t === 'app' ? `http://${up('app').ip}:8080` : `http://${up('db').ip}:5432`),
      pgConfig: () => ({ host: up('db').ip, port: 5432, user: 'stilldone_reader', password: 'reader', database: 'shop' }),
      container: (t) => { const name = t === 'app' ? 'app' : 'db'; up(name); return `${px}-${name}`; },
    };
  }

  /** Runs a "break it" (or fix it) action in the site's own sandbox. */
  act(siteId: string, action: ActionName): Promise<string> {
    if (!Object.hasOwn(ACTIONS, action)) return Promise.reject(new Error(`unknown action ${String(action)}`));
    return this.lock.run(siteId, async () => {
      this.touch(siteId);
      const px = prefixFor(siteId);
      const d = this.o.docker;
      const sql = (q: string) => d(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-d', 'shop', '-v', 'ON_ERROR_STOP=1', '-c', q]);
      switch (action) {
        case 'stop-db': await d(['stop', '-t', '5', `${px}-db`]); break;
        case 'start-db': await d(['start', `${px}-db`]); await this.waitForDb(px); break;
        case 'stop-app': await d(['stop', '-t', '1', `${px}-app`]); break;
        case 'start-app': await d(['start', `${px}-app`]); break;
        case 'pause-db': await d(['pause', `${px}-db`]); break;
        case 'unpause-db': await d(['unpause', `${px}-db`]); break;
        case 'drop-orders': await sql('DROP TABLE IF EXISTS orders CASCADE'); break;
        case 'delete-orders': await sql('DELETE FROM orders WHERE id IN (SELECT id FROM orders ORDER BY id DESC LIMIT 100)'); break;
        case 'delete-backup': await d(['exec', `${px}-db`, 'rm', '-f', '/var/lib/postgresql/data/backups/latest.dump']); break;
        case 'take-backup': await d(['exec', `${px}-db`, '/sandbox/bin/backup']); break;
        case 'restore-orders': return await d(['exec', '-u', 'postgres', `${px}-db`, '/sandbox/bin/restore-orders']);
        case 'revoke-app-login': await sql('ALTER ROLE app NOLOGIN'); break;
        case 'restore-app-login': await sql('ALTER ROLE app LOGIN'); break;
        case 'read-only-db': await sql('ALTER SYSTEM SET default_transaction_read_only = on'); await sql('SELECT pg_reload_conf()'); break;
        case 'writable-db': await sql('ALTER SYSTEM RESET default_transaction_read_only'); await sql('SELECT pg_reload_conf()'); break;
        case 'upgrade-db': await this.upgradeDb(siteId); break;
      }
      // A database that came back (or a new one) may have a new address.
      if (action === 'start-db' || action === 'upgrade-db' || action === 'start-app') await this.linkApp(siteId);
      return ACTIONS[action];
    });
  }

  /**
   * Runs the judge's own SQL (as the database owner) or shell command inside
   * their sandbox. Only under gVisor: the sandbox is the boundary, so it must
   * not share the host kernel directly. Input, output and time are capped,
   * and the time limit is enforced inside the container too.
   */
  console(siteId: string, kind: ConsoleKind, input: string, service: 'db' | 'app' = 'db'): Promise<{ ok: boolean; output: string }> {
    if (!this.consoleEnabled) return Promise.reject(new ConsoleDisabled('the console needs gVisor (SANDBOX_RUNTIME=runsc) on this host'));
    if (!input.trim()) return Promise.reject(new Error('nothing to run'));
    if (input.length > CONSOLE_LIMITS.inputChars) return Promise.reject(new Error(`input is over ${CONSOLE_LIMITS.inputChars} characters`));
    if (service !== 'db' && service !== 'app') return Promise.reject(new Error('service must be db or app'));
    return this.lock.run(siteId, () => {
      this.touch(siteId);
      const px = prefixFor(siteId);
      const limit = ['timeout', '-s', 'KILL', String(CONSOLE_LIMITS.timeoutSec)];
      const args = kind === 'sql'
        ? ['exec', '-i', `${px}-db`, ...limit, 'psql', '-U', 'postgres', '-d', 'shop', '-v', 'ON_ERROR_STOP=1']
        : ['exec', '-i', `${px}-${service}`, ...limit, 'sh', '-s'];
      return new Promise((resolve) => {
        const p = execFile('docker', args, { timeout: (CONSOLE_LIMITS.timeoutSec + 5) * 1000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
          const code = err && typeof err.code === 'number' ? err.code : err ? -1 : 0;
          let output = [stdout, stderr].map((x) => x.trim()).filter(Boolean).join('\n').slice(0, CONSOLE_LIMITS.outputChars);
          if (code === 137) output = `${output}\n(stopped after ${CONSOLE_LIMITS.timeoutSec} s)`.trim();
          resolve({ ok: !err, output: output || (err ? 'failed with no output' : 'done') });
        });
        p.stdin?.end(input.endsWith('\n') ? input : `${input}\n`);
      });
    });
  }

  /**
   * Dump-and-restore upgrade: dump everything from the running server, start
   * the new version on a fresh volume under the same name and network alias,
   * load the dump, take a fresh backup. If anything fails, the old database
   * is put back. The old volume stays until the sandbox goes.
   */
  private async upgradeDb(siteId: string): Promise<void> {
    const d = this.o.docker;
    const px = prefixFor(siteId);
    const to = imageMajor(this.o.upgradeImage);
    const current = await d(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-tAc', "select current_setting('server_version_num')::int / 10000"]);
    if (Number(current.trim()) >= to) return;
    const dump = await d(['exec', `${px}-db`, 'pg_dumpall', '-U', 'postgres', '--clean', '--if-exists'], { timeoutMs: 300_000 });
    await d(['rm', '-f', `${px}-db-old`]).catch(() => {});
    await d(['stop', '-t', '5', `${px}-db`]);
    await d(['rename', `${px}-db`, `${px}-db-old`]);
    await d(['network', 'disconnect', `${px}-net`, `${px}-db-old`]).catch(() => {});
    try {
      await d(['volume', 'rm', '-f', `${px}-pg${to}`]).catch(() => {});
      await d(['run', '-d', '--name', `${px}-db`, '--network-alias', 'db', ...this.dbFlags(siteId, to), this.o.upgradeImage]);
      await this.waitForDb(px);
      await d(['exec', '-i', `${px}-db`, 'psql', '-U', 'postgres', '-q', '-d', 'postgres'], { input: dump, timeoutMs: 300_000 });
      await d(['exec', `${px}-db`, '/sandbox/bin/backup']);
    } catch (e) {
      await d(['rm', '-f', `${px}-db`]).catch(() => {});
      // The half-loaded new volume must go, or a re-created database would come back on it.
      await d(['volume', 'rm', '-f', `${px}-pg${to}`]).catch(() => {});
      await d(['rename', `${px}-db-old`, `${px}-db`]);
      await d(['network', 'connect', '--alias', 'db', `${px}-net`, `${px}-db`]);
      await d(['start', `${px}-db`]);
      await this.waitForDb(px);
      throw new Error(`upgrade failed, the old database is back: ${(e as Error).message}`);
    }
  }

  async remove(siteId: string): Promise<void> {
    await this.lock.run(siteId, async () => {
      const px = prefixFor(siteId);
      const d = this.o.docker;
      await d(['rm', '-f', '-v', `${px}-app`, `${px}-db`, `${px}-db-old`]).catch(() => {});
      const vols = await d(['volume', 'ls', '-q', '--filter', `name=^${px}-pg`]).catch(() => '');
      for (const v of vols.split('\n').map((x) => x.trim()).filter(Boolean)) await d(['volume', 'rm', '-f', v]).catch(() => {});
      await d(['network', 'rm', `${px}-net`]).catch(() => {});
      this.o.lastUsed.delete(siteId);
    });
  }

  /** Wipes sandboxes not used within the TTL. Returns their sites. */
  async reapExpired(): Promise<string[]> {
    const cutoff = this.o.now() - this.o.ttlMs;
    const gone: string[] = [];
    for (const { siteId, at } of this.o.lastUsed.all()) {
      if (at <= cutoff) { await this.remove(siteId); gone.push(siteId); }
    }
    return gone;
  }
}

function imageMajor(image: string): number {
  const m = /:(\d+)/.exec(image);
  if (!m) throw new Error(`can't tell the Postgres version of ${image}`);
  return Number(m[1]);
}
