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
