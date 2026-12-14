import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { SandboxManager, prefixFor } from '../../src/sandbox/manager.js';
import { runCheck } from '../../src/contract/runners.js';
import type { Check } from '../../src/contract/types.js';

const dockerOk = (() => { try { execFileSync('docker', ['info'], { stdio: 'ignore' }); return true; } catch { return false; } })();

const health: Check = { id: 'h', title: 'App health', kind: 'http', target: 'app', path: '/health', expectStatus: 200 };
const rows: Check = { id: 's', title: 'Orders have rows', kind: 'sql', target: 'db', query: 'select count(*)::int from orders', expect: { op: 'gte', value: 1 } };
const restore: Check = { id: 'e', title: 'Backup restores', kind: 'exec', target: 'db', cmd: ['/sandbox/bin/verify-restore'], stdout: { op: 'gte', value: 1 }, timeoutMs: 60_000 };

test('a site sandbox starts healthy, breaks on demand and recovers', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  const site = `it-site-${process.pid}`;
  const m = new SandboxManager();
  try {
    await m.ensure(site);
    const tg = m.targets(site);
    for (const c of [health, rows, restore]) assert.equal((await runCheck(c, tg)).ok, true, c.title);

    await m.act(site, 'revoke-app-login');
    assert.equal((await runCheck(health, tg)).ok, false);
    await m.act(site, 'restore-app-login');
    assert.equal((await runCheck(health, tg)).ok, true);

    await m.act(site, 'delete-backup');
    assert.equal((await runCheck(restore, tg)).ok, false);
    await m.act(site, 'take-backup');
    assert.equal((await runCheck(restore, tg)).ok, true);

    const version: Check = { id: 'v', title: 'Postgres 16', kind: 'sql', target: 'db', query: "select current_setting('server_version_num')::int / 10000", expect: { op: 'eq', value: 16 } };
    assert.equal((await runCheck(version, tg)).ok, false, 'starts on 14');
    await m.act(site, 'upgrade-db');
    for (const c of [version, health, rows, restore]) assert.equal((await runCheck(c, tg)).ok, true, `after upgrade: ${c.title}`);

    await m.act(site, 'drop-orders');
    assert.equal((await runCheck(rows, tg)).ok, false);

    // ensure() again is a no-op that keeps the same containers.
    const again = await m.ensure(site);
    assert.equal(again.prefix, prefixFor(site));
  } finally {
    await m.remove(site);
  }
});

test('two sites cannot reach each other or the internet', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  const a = `it-iso-a-${process.pid}`, b = `it-iso-b-${process.pid}`;
  const m = new SandboxManager();
  const reach = (args: string[]) => { try { execFileSync('docker', args, { stdio: 'pipe', timeout: 20_000 }); return true; } catch { return false; } };
  try {
    await m.ensure(a);
    const bInfo = await m.ensure(b);
    const pa = prefixFor(a);
    assert.equal(reach(['exec', `${pa}-app`, 'pg_isready', '-h', 'db', '-t', '5']), true, 'own db');
    assert.equal(reach(['exec', `${pa}-app`, 'pg_isready', '-h', bInfo.dbIp, '-t', '5']), false, 'other site db');
    assert.equal(reach(['exec', `${pa}-app`, 'wget', '-q', '-T', '5', '-O', '/dev/null', 'http://example.com']), false, 'internet');
  } finally {
    await m.remove(a);
    await m.remove(b);
  }
});

test('expired sandboxes are reaped', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  let now = 1_000_000;
  const site = `it-reap-${process.pid}`;
  const m = new SandboxManager({ ttlMs: 1000, now: () => now });
  await m.ensure(site);
  now += 5000;
  assert.deepEqual(await m.reapExpired(), [site]);
  const left = execFileSync('docker', ['ps', '-a', '--filter', `name=${prefixFor(site)}`, '--format', '{{.Names}}']).toString().trim();
  assert.equal(left, '');
});

test('sandbox containers are locked down', { timeout: 240_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  const site = `it-lock-${process.pid}`;
  const m = new SandboxManager();
  try {
    await m.ensure(site);
    const px = prefixFor(site);
    for (const name of [`${px}-db`, `${px}-app`]) {
      const hc = execFileSync('docker', ['inspect', '-f', '{{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}}', name]).toString();
      assert.match(hc, /ALL/, `${name} drops capabilities`);
      assert.match(hc, /no-new-privileges/);
      assert.match(hc, /true/, `${name} has a read-only root`);
      assert.match(hc, /70:70/, `${name} is not root`);
      const uid = execFileSync('docker', ['exec', name, 'id', '-u']).toString().trim();
      assert.equal(uid, '70');
      const write = execFileSync('docker', ['exec', name, 'sh', '-c', 'touch /etc/x 2>&1; echo $?']).toString();
      assert.doesNotMatch(write.trim().split('\n').pop() ?? '', /^0$/, `${name} cannot write its root`);
    }
  } finally {
    await m.remove(site);
  }
});

test('the console and the new break actions act on the real sandbox', { timeout: 300_000 }, async (t) => {
  if (!dockerOk) return t.skip('docker not available');
  const site = `it-console-${process.pid}`;
  const m = new SandboxManager();
  const writable: Check = { id: 'w', title: 'Database accepts writes', kind: 'sql', target: 'db', query: "select current_setting('default_transaction_read_only')", expect: { op: 'eq', value: 'off' } };
  const all500: Check = { id: 'n', title: '500 orders', kind: 'sql', target: 'db', query: 'select count(*)::int from orders', expect: { op: 'gte', value: 500 }, timeoutMs: 4000 };
  try {
    await m.ensure(site);
    const tg = m.targets(site);

    const sql = await m.console(site, 'sql', 'select count(*) from orders;');
    assert.equal(sql.ok, true);
    assert.match(sql.output, /500/);
    const sh = await m.console(site, 'shell', 'id -u; hostname', 'app');
    assert.equal(sh.ok, true);
    assert.match(sh.output, /^70\n/);
    const bad = await m.console(site, 'sql', 'select * from nope;');
    assert.equal(bad.ok, false);
    assert.match(bad.output, /nope/);
    await assert.rejects(m.console(site, 'shell', 'x'.repeat(5000)), /over 4000/);
    const out = await m.console(site, 'shell', 'wget -q -T 3 -O- http://example.com >/dev/null 2>&1 && echo open || echo blocked');
    assert.match(out.output, /blocked/, 'console has no internet either');

    await m.act(site, 'read-only-db');
    assert.equal((await runCheck(writable, tg)).ok, false);
    await m.act(site, 'writable-db');
    assert.equal((await runCheck(writable, tg)).ok, true);

    await m.act(site, 'delete-orders');
    assert.equal((await runCheck(all500, tg)).ok, false);

    await m.act(site, 'pause-db');
    assert.equal((await runCheck(health, tg)).ok, false);
    await m.act(site, 'unpause-db');
    assert.equal((await runCheck(health, tg)).ok, true);

    await m.act(site, 'fill-db-disk');
    const ins = await m.console(site, 'sql', "insert into orders (customer, total_cents) select 'x', 1 from generate_series(1, 200000);");
    assert.equal(ins.ok, false, 'a full disk refuses writes');
    await m.act(site, 'free-db-disk');
    const ins2 = await m.console(site, 'sql', "insert into orders (customer, total_cents) values ('x', 1);");
    assert.equal(ins2.ok, true, ins2.output);
  } finally {
    await m.remove(site);
  }
});
