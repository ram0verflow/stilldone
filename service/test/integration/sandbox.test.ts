// Real sandboxes in Docker: lockdown, isolation (including from the host),
// persistence, the break-it actions, the console gate, concurrency and the
// Postgres upgrade. Skips without Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFacts } from '../../src/agent/facts.js';
import { runCheck } from '../../src/contract/runners.js';
import type { Check } from '../../src/contract/types.js';
import { BIN_DIR, bridgeFor, ConsoleDisabled, prefixFor, SandboxManager } from '../../src/sandbox/manager.js';

const dockerOk = (() => { try { execFileSync('docker', ['info'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const sh = (args: string[]) => { try { return { ok: true, out: execFileSync('docker', args, { stdio: 'pipe', timeout: 30_000 }).toString().trim() }; } catch (e) { return { ok: false, out: String((e as { stderr?: Buffer }).stderr ?? e) }; } };
/**
 * Checks reach sandboxes by container IP, as the service does on its Linux
 * host. Docker on macOS (Docker Desktop, colima) runs containers in a VM whose
 * IPs the Mac can't route to, so those tests only run on Linux.
 */
const ipOk = process.platform === 'linux';
const NO_IP = 'container IPs are not reachable from this host (Docker on macOS); run on Linux';

const health: Check = { id: 'h', title: 'App health', kind: 'http', target: 'app', path: '/health', expectStatus: 200, timeoutMs: 5000 };
const rows: Check = { id: 's', title: 'Orders have rows', kind: 'sql', target: 'db', query: 'select count(*)::int from orders', expect: { op: 'gte', value: 500 }, timeoutMs: 5000 };
const restore: Check = { id: 'e', title: 'Backup restores', kind: 'exec', target: 'db', cmd: ['/sandbox/bin/verify-restore'], stdout: { op: 'gte', value: 1 }, timeoutMs: 60_000 };
const version: Check = { id: 'v', title: 'Postgres 16', kind: 'sql', target: 'db', query: "select current_setting('server_version_num')::int / 10000", expect: { op: 'eq', value: 16 } };
const writable: Check = { id: 'w', title: 'writable', kind: 'sql', target: 'db', query: "select current_setting('default_transaction_read_only')", expect: { op: 'eq', value: 'off' } };

async function withSandbox(name: string, o: ConstructorParameters<typeof SandboxManager>[0], fn: (m: SandboxManager, site: string) => Promise<void>) {
  const site = `it-${name}-${process.pid}`;
  const m = new SandboxManager(o);
  try {
    await m.ensure(site);
    await fn(m, site);
  } finally {
    await m.remove(site);
  }
}

const ok = async (m: SandboxManager, site: string, c: Check) => (await runCheck(c, await m.targets(site))).ok;
/** Passes within a few seconds, as the reconciler would see it on its next checks. */
const eventually = async (m: SandboxManager, site: string, c: Check) => {
  for (let i = 0; i < 10; i++) { if (await ok(m, site, c)) return true; await new Promise((r) => setTimeout(r, 1000)); }
  return false;
};

test('a sandbox starts healthy, is locked down, and the drafter can read it', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  if (!ipOk) return t.skip(NO_IP);
  await withSandbox('lock', {}, async (m, site) => {
    for (const c of [health, rows, restore]) assert.equal(await ok(m, site, c), true, c.title);
    // The demo outcome "health endpoint answers within 500 ms" must be true out of the box.
    assert.equal(await eventually(m, site, { ...health, maxLatencyMs: 500 }), true, 'health answers within 500 ms');
    const px = prefixFor(site);
    for (const name of [`${px}-db`, `${px}-app`]) {
      const hc = sh(['inspect', '-f', '{{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}} {{.HostConfig.RestartPolicy.Name}}', name]).out;
      assert.match(hc, /ALL/, `${name} drops capabilities`);
      assert.match(hc, /no-new-privileges/);
      assert.match(hc, /true 70:70 unless-stopped/, `${name}: read-only, not root, restarts with Docker`);
    }
    const labels = sh(['inspect', '-f', '{{json .Config.Labels}}', `${px}-db`]).out;
    assert.doesNotMatch(labels, new RegExp(site), 'labels never name the site');
    const facts = await readFacts(await m.targets(site));
    assert.deepEqual(facts.tables, ['orders']);
    assert.equal(facts.pgMajor, 14);
    // Checks connect as the read-only role, even if a query tries to write.
    const w = await runCheck({ id: 'x', title: 'x', kind: 'sql', target: 'db', query: 'delete from orders returning 1', expect: { op: 'nonEmpty' } }, await m.targets(site));
    assert.equal(w.ok, false);
    assert.match(w.error ?? '', /read-only|permission denied/);
  });
});

test('sandboxes cannot reach each other, the internet, or the host (audit H1)', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  if (!ipOk) return t.skip(NO_IP);
  const a = `it-iso-a-${process.pid}`, b = `it-iso-b-${process.pid}`;
  const m = new SandboxManager();
  try {
    await m.ensure(a);
    await m.ensure(b);
    const pa = prefixFor(a);
    const bDb = sh(['inspect', '-f', `{{(index .NetworkSettings.Networks "${prefixFor(b)}-net").IPAddress}}`, `${prefixFor(b)}-db`]).out;
    assert.equal(sh(['exec', `${pa}-app`, 'pg_isready', '-h', 'db', '-t', '5']).ok, true, 'own db');
    assert.equal(sh(['exec', `${pa}-app`, 'pg_isready', '-h', bDb, '-t', '5']).ok, false, 'other site db');
    assert.equal(sh(['exec', `${pa}-app`, 'wget', '-q', '-T', '5', '-O', '/dev/null', 'http://example.com']).ok, false, 'internet');
    assert.equal(sh(['network', 'inspect', '-f', '{{index .Options "com.docker.network.bridge.name"}}', `${pa}-net`]).out, bridgeFor(a));

    // The host: the bridge gateway is the host. The firewall script drops what sandboxes send it.
    const gateway = sh(['network', 'inspect', '-f', '{{(index .IPAM.Config 0).Gateway}}', `${pa}-net`]).out;
    const http = await import('node:http');
    const hostListener = http.createServer((_q, r) => { r.end('host'); });
    await new Promise<void>((r) => hostListener.listen(18080, '0.0.0.0', r));
    try {
      const firewall = fileURLToPath(new URL('../../../scripts/sandbox-firewall.sh', import.meta.url));
      let applied = false;
      try { execFileSync('bash', [firewall], { stdio: 'pipe' }); applied = true; } catch { /* not root, or no iptables */ }
      if (!applied) { t.diagnostic('firewall not applied here (needs root and iptables); host reachability not asserted'); return; }
      assert.equal(sh(['exec', `${pa}-app`, 'wget', '-q', '-T', '3', '-O', '-', `http://${gateway}:18080/`]).ok, false, 'host port unreachable');
      // Host-initiated checks still work through the firewall.
      assert.equal(await ok(m, a, health), true);
    } finally {
      hostListener.close();
    }
  } finally {
    await m.remove(a);
    await m.remove(b);
  }
});

test('data survives stop/start and the break-it actions break and repair (audit H2)', { timeout: 300_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  if (!ipOk) return t.skip(NO_IP);
  await withSandbox('persist', {}, async (m, site) => {
    await m.act(site, 'stop-db');
    const stopped = await runCheck(rows, await m.targets(site));
    assert.equal(stopped.ok, false);
    assert.equal(stopped.inconclusive, undefined, 'a stopped db is a real failure');
    assert.match(stopped.error ?? '', /db is stopped/);
    await m.act(site, 'start-db');
    for (const c of [rows, restore, health]) assert.equal(await ok(m, site, c), true, `after restart: ${c.title}`);

    await m.act(site, 'revoke-app-login');
    assert.equal(await ok(m, site, health), false);
    await m.act(site, 'restore-app-login');
    assert.equal(await ok(m, site, health), true);
    await m.act(site, 'delete-backup');
    assert.equal(await ok(m, site, restore), false);
    await m.act(site, 'take-backup');
    assert.equal(await ok(m, site, restore), true);
    await m.act(site, 'read-only-db');
    assert.equal(await ok(m, site, writable), false);
    await m.act(site, 'writable-db');
    assert.equal(await ok(m, site, writable), true);
    await m.act(site, 'delete-orders');
    assert.equal(await ok(m, site, rows), false);
    assert.match(await m.act(site, 'restore-orders'), /restored 100 orders/);
    assert.equal(await ok(m, site, rows), true);
    await m.act(site, 'drop-orders');
    assert.match(await m.act(site, 'restore-orders'), /restored 500 orders/);
    assert.equal(await ok(m, site, rows), true);
    await m.act(site, 'pause-db');
    assert.equal(await ok(m, site, { ...health, timeoutMs: 3000 }), false);
    await m.act(site, 'unpause-db');
    assert.equal(await eventually(m, site, health), true);
  });
});

test('concurrent restore checks do not collide (audit H5)', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  await withSandbox('restore', {}, async (m, site) => {
    const tg = await m.targets(site);
    const results = await Promise.all([1, 2, 3].map(() => runCheck(restore, tg)));
    assert.deepEqual(results.map((r) => r.ok), [true, true, true], results.map((r) => r.error).join(' | '));
  });
});

test('the console is off without gVisor, and stays inside the sandbox when allowed (audit H10)', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  await withSandbox('console', {}, async (m, site) => {
    await assert.rejects(m.console(site, 'sql', 'select 1'), ConsoleDisabled);
  });
  await withSandbox('console2', { allowUnsafeConsole: true }, async (m, site) => {
    const sql = await m.console(site, 'sql', 'select count(*) from orders;');
    assert.equal(sql.ok, true);
    assert.match(sql.output, /500/);
    const out = await m.console(site, 'shell', 'id -u; wget -q -T 3 -O- http://example.com >/dev/null 2>&1 && echo open || echo blocked', 'app');
    assert.match(out.output, /^70\nblocked$/);
    await assert.rejects(m.console(site, 'shell', 'x'.repeat(5000)), /over 4000/);
  });
});

test('a missing sandbox is inconclusive, and the upgrade to 16 keeps the data', { timeout: 300_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  if (!ipOk) return t.skip(NO_IP);
  const m = new SandboxManager();
  await assert.rejects(m.targets('never-created'), /no sandbox/);
  await withSandbox('upgrade', {}, async (mm, site) => {
    assert.equal(await ok(mm, site, version), false, 'starts on 14');
    await mm.act(site, 'upgrade-db');
    for (const c of [version, health, rows, restore]) assert.equal(await ok(mm, site, c), true, `after upgrade: ${c.title}`);
    await mm.act(site, 'stop-db');
    await mm.act(site, 'start-db');
    assert.equal(await ok(mm, site, version), true, 'still 16 after a restart');
    // The app pins "db" to the database's address (gVisor has no embedded DNS).
    const dbIp = sh(['inspect', '-f', `{{with index .NetworkSettings.Networks "${prefixFor(site)}-net"}}{{.IPAddress}}{{end}}`, `${prefixFor(site)}-db`]).out;
    assert.match(sh(['inspect', '-f', '{{join .HostConfig.ExtraHosts " "}}', `${prefixFor(site)}-app`]).out, new RegExp(`db:${dbIp.replace(/\./g, '\\.')}`));
    // A database container that disappears comes back on 16, not on the old 14 volume.
    sh(['rm', '-f', `${prefixFor(site)}-db`]);
    await mm.ensure(site);
    for (const c of [version, health, rows]) assert.equal(await eventually(mm, site, c), true, `re-created: ${c.title}`);
  });
});

test('a deploy that replaces the scripts directory does not leave sandboxes without scripts', { timeout: 300_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  if (!ipOk) return t.skip(NO_IP);
  const dir = mkdtempSync(join(tmpdir(), 'sd-bin-'));
  const bin = join(dir, 'bin');
  cpSync(BIN_DIR, bin, { recursive: true });
  try {
    await withSandbox('heal', { binDir: bin }, async (m, site) => {
      assert.equal(await ok(m, site, health), true);
      // What deploy.sh used to do to the mounted directory: replace it.
      renameSync(bin, join(dir, 'old'));
      cpSync(BIN_DIR, bin, { recursive: true });
      rmSync(join(dir, 'old'), { recursive: true });
      assert.equal(await ok(m, site, health), false, 'the running app lost its scripts');
      await m.ensure(site);
      for (const c of [health, rows, restore]) assert.equal(await eventually(m, site, c), true, `healed: ${c.title}`);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expired sandboxes are reaped, and the cap refuses new ones', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  let now = 1_000_000;
  const site = `it-reap-${process.pid}`;
  const m = new SandboxManager({ ttlMs: 1000, now: () => now, maxSandboxes: 1 });
  await m.ensure(site);
  await assert.rejects(m.ensure(`it-reap-other-${process.pid}`), /sandbox slot/);
  now += 5000;
  assert.deepEqual(await m.reapExpired(), [site]);
  assert.equal(sh(['ps', '-a', '--filter', `name=${prefixFor(site)}`, '--format', '{{.Names}}']).out, '');
  assert.equal(sh(['volume', 'ls', '-q', '--filter', `name=${prefixFor(site)}`]).out, '', 'volumes go too');
});
