// One isolated sandbox per Jira site: a Postgres "db" and a small "app" on an
// internal Docker network with no route out. Judges break things in it; the
// reconciler notices. Sandboxes expire and are wiped.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { TargetResolver } from '../contract/runners.js';

const BIN_DIR = fileURLToPath(new URL('../../sandbox/bin', import.meta.url));
/** The postgres user in the alpine images. */
const PG_UID = '70';
/** In-memory disk for the database; "fill the disk" fills this. */
const DB_DISK = '256m';

export interface SandboxOptions {
  /** Image the database starts on. Postgres 14 by default, so "upgrade to 16" is real work. */
  image?: string;
  /** Image the upgrade-db action moves the database to. */
  upgradeImage?: string;
  /** How long a sandbox lives after it was last ensured. */
  ttlMs?: number;
  memory?: string;
  cpus?: string;
  /** Kept for deployments that publish ports; local setups use container IPs. */
  host?: string;
  /** Container runtime, e.g. "runsc" for gVisor on the public host. Empty uses Docker's default. */
  runtime?: string;
  docker?: (args: string[], timeoutMs?: number) => Promise<string>;
  now?: () => number;
}

export interface SandboxInfo { siteId: string; prefix: string; dbIp: string; appIp: string; expiresAt: number }

/** The "break it" menu. Each is a real operation on the judge's own sandbox. */
export const ACTIONS = {
  'stop-db': 'Stop the database',
  'start-db': 'Start the database',
  'stop-app': 'Stop the app',
  'start-app': 'Start the app',
  'drop-orders': 'Drop the orders table',
  'delete-backup': 'Delete the latest backup',
  'take-backup': 'Take a backup now',
  'revoke-app-login': 'Revoke the app user\'s login',
  'restore-app-login': 'Restore the app user\'s login',
  'upgrade-db': 'Upgrade the database to Postgres 16',
  'delete-orders': 'Delete the 100 newest orders',
  'pause-db': 'Freeze the database',
  'unpause-db': 'Unfreeze the database',
  'read-only-db': 'Make the database read-only',
  'writable-db': 'Make the database writable again',
  'fill-db-disk': "Fill the database's disk",
  'free-db-disk': "Free the database's disk",
} as const;

/** The free-form console: real admin access, but only inside the site's own sandbox. */
export type ConsoleKind = 'sql' | 'shell';
export const CONSOLE_LIMITS = { inputChars: 4000, outputChars: 8000, timeoutMs: 30_000 } as const;

export type ActionName = keyof typeof ACTIONS;

function defaultDocker(args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`docker ${args[0]} failed: ${(stderr || err.message).trim().slice(0, 300)}`));
      else resolve(stdout.trim());
    });
  });
}

export function prefixFor(siteId: string): string {
  return `sd-${createHash('sha256').update(siteId).digest('hex').slice(0, 12)}`;
}

export class SandboxManager {
  private o: Required<SandboxOptions>;
  private cache = new Map<string, SandboxInfo>();
  private creating = new Map<string, Promise<SandboxInfo>>();

  constructor(o: SandboxOptions = {}) {
    this.o = {
      image: 'mirror.gcr.io/library/postgres:14-alpine',
      upgradeImage: 'mirror.gcr.io/library/postgres:16-alpine',
      ttlMs: 6 * 60 * 60 * 1000,
      memory: '512m',
      cpus: '0.5',
      host: '127.0.0.1',
      runtime: process.env.SANDBOX_RUNTIME ?? '',
      docker: defaultDocker,
      now: () => Date.now(),
      ...o,
    };
  }

  /** Creates the site's sandbox if missing and extends its life. Safe to call often. */
  ensure(siteId: string): Promise<SandboxInfo> {
    const inflight = this.creating.get(siteId);
    if (inflight) return inflight;
    const p = this.doEnsure(siteId).finally(() => this.creating.delete(siteId));
    this.creating.set(siteId, p);
    return p;
  }

  private async doEnsure(siteId: string): Promise<SandboxInfo> {
    const cached = this.cache.get(siteId);
    if (cached && cached.expiresAt > this.o.now()) {
      // Already running: just extend its life.
      cached.expiresAt = this.o.now() + this.o.ttlMs;
      return cached;
    }
    const d = this.o.docker;
    const px = prefixFor(siteId);
    const expiresAt = this.o.now() + this.o.ttlMs;
    const exists = await d(['ps', '-a', '--filter', `name=^${px}-db$`, '--format', '{{.Names}}']);
    if (!exists) {
      await d(['network', 'create', '--internal', '--label', 'stilldone=1', '--label', `stilldone.site=${siteId}`, `${px}-net`]).catch((e: Error) => {
        if (!/already exists/.test(e.message)) throw e;
      });
      await d(['run', '-d', '--name', `${px}-db`, '--network-alias', 'db', ...this.dbFlags(siteId), this.o.image]);
      await this.waitForDb(px);
      await d(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', '/sandbox/bin/seed.sql']);
      await d(['exec', `${px}-db`, '/sandbox/bin/backup']);
      await d(['run', '-d', '--name', `${px}-app`, '--network-alias', 'app', ...this.lockedDown(siteId), '--tmpfs', '/tmp:rw,size=16m',
        '-e', 'PGPASSWORD=app', '--entrypoint', 'nc', this.o.image, '-lk', '-p', '8080', '-e', '/sandbox/bin/http-handler']);
    }
    await d(['container', 'update', '--restart', 'no', `${px}-db`]).catch(() => {});
    const info: SandboxInfo = { siteId, prefix: px, dbIp: await this.ip(`${px}-db`), appIp: await this.ip(`${px}-app`), expiresAt };
    this.cache.set(siteId, info);
    return info;
  }

  /**
   * Flags every sandbox container gets: its site's internal network, resource
   * caps, no Linux capabilities, no privilege gain, a read-only root file
   * system and a non-root user (uid 70, "postgres" in the alpine images).
   */
  private lockedDown(siteId: string): string[] {
    const px = prefixFor(siteId);
    const f = [
      '--network', `${px}-net`, '--label', 'stilldone=1', '--label', `stilldone.site=${siteId}`,
      '--memory', this.o.memory, '--memory-swap', this.o.memory, '--cpus', this.o.cpus, '--pids-limit', '256',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--user', `${PG_UID}:${PG_UID}`,
      '--restart', 'no', '-v', `${BIN_DIR}:/sandbox/bin:ro`,
    ];
    if (this.o.runtime) f.push('--runtime', this.o.runtime);
    return f;
  }

  /** The database's writable places live in memory, capped, owned by its user. */
  private dbFlags(siteId: string): string[] {
    const own = `uid=${PG_UID},gid=${PG_UID}`;
    return [
      ...this.lockedDown(siteId),
      '--tmpfs', `/var/lib/postgresql:rw,size=${DB_DISK},${own},mode=0700`,
      '--tmpfs', `/var/lib/postgresql/data:rw,size=${DB_DISK},${own},mode=0700`,
      '--tmpfs', `/var/run/postgresql:rw,size=8m,${own}`,
      '--tmpfs', `/backups:rw,size=64m,${own}`,
      '--tmpfs', '/tmp:rw,size=32m,mode=1777',
      '-e', 'POSTGRES_PASSWORD=sandbox', '-e', 'PGDATA=/var/lib/postgresql/data/pgdata',
    ];
  }

  private async waitForDb(px: string): Promise<void> {
    for (let i = 0; i < 120; i++) {
      // The official image restarts once during init; wait for the real server.
      const ok = await this.o.docker(['exec', `${px}-db`, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'], 5000).then(() => true, () => false);
      if (ok) {
        const ready = await this.o.docker(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-h', '127.0.0.1', '-tAc', 'select 1'], 5000).then(() => true, () => false);
        if (ready) return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error('sandbox database did not start');
  }

  private async ip(name: string): Promise<string> {
    const out = await this.o.docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name]).catch(() => '');
    return out.split(/\s+/)[0] ?? '';
  }

  /** Where checks for this site run. IPs are refreshed after start actions. */
  targets(siteId: string): TargetResolver {
    const px = prefixFor(siteId);
    const info = () => this.cache.get(siteId);
    return {
      httpBase: (t) => (t === 'app' ? `http://${info()?.appIp || '0.0.0.0'}:8080` : `http://${info()?.dbIp || '0.0.0.0'}:5432`),
      pgConfig: () => ({ host: info()?.dbIp || '0.0.0.0', port: 5432, user: 'postgres', password: 'sandbox', database: 'shop' }),
      container: (t) => `${px}-${t === 'app' ? 'app' : 'db'}`,
    };
  }

  /** Runs a "break it" (or fix it) action in the site's own sandbox. */
  async act(siteId: string, action: ActionName): Promise<string> {
    if (!(action in ACTIONS)) throw new Error(`unknown action ${String(action)}`);
    const px = prefixFor(siteId);
    const d = this.o.docker;
    const sql = (q: string) => d(['exec', `${px}-db`, 'psql', '-U', 'postgres', '-d', 'shop', '-v', 'ON_ERROR_STOP=1', '-c', q]);
    switch (action) {
      case 'stop-db': await d(['stop', '-t', '5', `${px}-db`]); break;
      case 'start-db': await d(['start', `${px}-db`]); await this.waitForDb(px); break;
      case 'stop-app': await d(['stop', '-t', '1', `${px}-app`]); break;
      case 'start-app': await d(['start', `${px}-app`]); break;
      case 'drop-orders': await sql('DROP TABLE IF EXISTS orders CASCADE'); break;
      case 'delete-backup': await d(['exec', `${px}-db`, 'rm', '-f', '/backups/latest.dump']); break;
      case 'take-backup': await d(['exec', `${px}-db`, '/sandbox/bin/backup']); break;
      case 'revoke-app-login': await sql('ALTER ROLE app NOLOGIN'); break;
      case 'restore-app-login': await sql('ALTER ROLE app LOGIN'); break;
      case 'upgrade-db': await this.upgradeDb(siteId); break;
      case 'delete-orders': await sql('DELETE FROM orders WHERE id IN (SELECT id FROM orders ORDER BY id DESC LIMIT 100)'); break;
      case 'pause-db': await d(['pause', `${px}-db`]); break;
      case 'unpause-db': await d(['unpause', `${px}-db`]); break;
      case 'read-only-db': await sql('ALTER SYSTEM SET default_transaction_read_only = on'); await sql('SELECT pg_reload_conf()'); break;
      case 'writable-db': await sql('ALTER SYSTEM RESET default_transaction_read_only'); await sql('SELECT pg_reload_conf()'); break;
      case 'fill-db-disk': await d(['exec', `${px}-db`, 'sh', '-c', 'dd if=/dev/zero of=$PGDATA/fill.bin bs=1M count=1024 2>/dev/null; true']); break;
      case 'free-db-disk': await d(['exec', `${px}-db`, 'sh', '-c', 'rm -f $PGDATA/fill.bin']); break;
    }
    if (action.startsWith('start-') || action === 'upgrade-db') {
      const cur = this.cache.get(siteId);
      if (cur) this.cache.set(siteId, { ...cur, dbIp: await this.ip(`${px}-db`), appIp: await this.ip(`${px}-app`) });
    }
    return ACTIONS[action];
  }

  /**
   * Runs the judge's own SQL (as the database owner) or shell command inside
   * their sandbox. The sandbox is the boundary: no internet, no other sites,
   * no host access, capped resources. Input, output and time are capped too.
   */
  async console(siteId: string, kind: ConsoleKind, input: string, service: 'db' | 'app' = 'db'): Promise<{ ok: boolean; output: string }> {
    if (!input.trim()) throw new Error('nothing to run');
    if (input.length > CONSOLE_LIMITS.inputChars) throw new Error(`input is over ${CONSOLE_LIMITS.inputChars} characters`);
    if (service !== 'db' && service !== 'app') throw new Error('service must be db or app');
    const px = prefixFor(siteId);
    const args = kind === 'sql'
      ? ['exec', '-i', `${px}-db`, 'psql', '-U', 'postgres', '-d', 'shop', '-v', 'ON_ERROR_STOP=1']
      : ['exec', '-i', `${px}-${service}`, 'sh', '-s'];
    return new Promise((resolve) => {
      const p = execFile('docker', args, { timeout: CONSOLE_LIMITS.timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
        const output = [stdout, stderr].map((x) => x.trim()).filter(Boolean).join('\n').slice(0, CONSOLE_LIMITS.outputChars);
        resolve({ ok: !err, output: output || (err ? 'failed with no output' : 'done') });
      });
      p.stdin?.end(input.endsWith('\n') ? input : `${input}\n`);
    });
  }

  /**
   * Dump-and-restore upgrade: dump everything from the running server, start the
   * new version under the same network alias, load the dump, take a fresh backup.
   * The old container is kept stopped as <prefix>-db-old until the sandbox goes.
   */
  private async upgradeDb(siteId: string): Promise<void> {
    const d = this.o.docker;
    const px = prefixFor(siteId);
    const dump = await d(['exec', `${px}-db`, 'pg_dumpall', '-U', 'postgres', '--clean', '--if-exists'], 120_000);
    await d(['rm', '-f', `${px}-db-old`]).catch(() => {});
    await d(['stop', '-t', '5', `${px}-db`]);
    await d(['rename', `${px}-db`, `${px}-db-old`]);
    await d(['network', 'disconnect', `${px}-net`, `${px}-db-old`]).catch(() => {});
    await d(['run', '-d', '--name', `${px}-db`, '--network-alias', 'db', ...this.dbFlags(siteId), this.o.upgradeImage]);
    await this.waitForDb(px);
    await this.load(`${px}-db`, dump);
    await d(['exec', `${px}-db`, '/sandbox/bin/backup']);
  }

  /** Feeds SQL to psql in a container through stdin. */
  private load(container: string, sqlText: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = execFile('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-q', '-d', 'postgres'],
        { timeout: 120_000, maxBuffer: 4 << 20 }, (err, _out, stderr) => {
          if (err) reject(new Error(`restore failed: ${(stderr || err.message).slice(0, 300)}`)); else resolve();
        });
      p.stdin?.end(sqlText);
    });
  }

  async remove(siteId: string): Promise<void> {
    const px = prefixFor(siteId);
    await this.o.docker(['rm', '-f', '-v', `${px}-app`, `${px}-db`, `${px}-db-old`]).catch(() => {});
    await this.o.docker(['network', 'rm', `${px}-net`]).catch(() => {});
    this.cache.delete(siteId);
  }

  /** After a restart, picks up sandboxes that are still running and gives them a fresh TTL. */
  async rehydrate(): Promise<string[]> {
    const out = await this.o.docker(['ps', '-a', '--filter', 'label=stilldone=1', '--format', '{{.Label "stilldone.site"}}']).catch(() => '');
    const sites = [...new Set(out.split('\n').map((x) => x.trim()).filter(Boolean))];
    for (const siteId of sites) {
      const px = prefixFor(siteId);
      this.cache.set(siteId, { siteId, prefix: px, dbIp: await this.ip(`${px}-db`), appIp: await this.ip(`${px}-app`), expiresAt: this.o.now() + this.o.ttlMs });
    }
    return sites;
  }

  has(siteId: string): boolean { return this.cache.has(siteId); }

  /** Wipes sandboxes past their expiry. */
  async reapExpired(): Promise<string[]> {
    const now = this.o.now();
    const gone: string[] = [];
    for (const [siteId, info] of this.cache) {
      if (info.expiresAt <= now) { await this.remove(siteId); gone.push(siteId); }
    }
    return gone;
  }
}
