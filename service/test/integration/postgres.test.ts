// Runs the SQL and exec checks against a real Postgres in Docker.
// Skips when Docker is not available.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { runCheck, type TargetResolver } from '../../src/contract/runners.js';

const IMAGE = process.env.PG_IMAGE ?? 'mirror.gcr.io/library/postgres:16-alpine';
const NAME = `stilldone-it-pg-${process.pid}`;
let port = 0;
let dockerOk = true;

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

before(async () => {
  try { docker('info', '--format', '{{.ServerVersion}}'); } catch { dockerOk = false; return; }
  docker('run', '-d', '--rm', '--name', NAME, '-e', 'POSTGRES_PASSWORD=pw', '-p', '127.0.0.1::5432', IMAGE);
  port = Number(docker('port', NAME, '5432/tcp').split(':').pop());
  for (let i = 0; i < 60; i++) {
    try { docker('exec', NAME, 'pg_isready', '-U', 'postgres', '-h', '127.0.0.1'); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  docker('exec', NAME, 'psql', '-U', 'postgres', '-c', "create table orders(id int); insert into orders select generate_series(1,250);");
});
after(() => { if (dockerOk) try { docker('rm', '-f', NAME); } catch { /* gone */ } });

const t = (): TargetResolver => ({
  httpBase: () => 'http://127.0.0.1:1',
  pgConfig: () => ({ host: '127.0.0.1', port, user: 'postgres', password: 'pw', database: 'postgres' }),
  container: () => NAME,
});

test('sql: server version is 16', async (ctx) => {
  if (!dockerOk) return ctx.skip('no docker');
  const e = await runCheck({ id: 'v', title: 'on 16', kind: 'sql', target: 'db', query: "select current_setting('server_version_num')::int / 10000", expect: { op: 'eq', value: 16 } }, t());
  assert.equal(e.ok, true, `${e.observed} ${e.error ?? ''}`);
});

test('sql: row count threshold', async (ctx) => {
  if (!dockerOk) return ctx.skip('no docker');
  const ok = await runCheck({ id: 'n', title: 'rows', kind: 'sql', target: 'db', query: 'select count(*) from orders', expect: { op: 'gte', value: 200 } }, t());
  assert.equal(ok.ok, true);
  assert.equal(ok.observed, '250');
});

test('sql: checks are read-only even if the query tries to write', async (ctx) => {
  if (!dockerOk) return ctx.skip('no docker');
  const e = await runCheck({ id: 'w', title: 'write', kind: 'sql', target: 'db', query: 'delete from orders returning 1', expect: { op: 'eq', value: 1 } }, t());
  assert.equal(e.ok, false);
  assert.match(e.error ?? '', /read-only/);
  assert.equal(docker('exec', NAME, 'psql', '-U', 'postgres', '-tAc', 'select count(*) from orders'), '250');
});

test('sql: a multi-statement query cannot escape the read-only transaction (audit M1)', async (ctx) => {
  if (!dockerOk) return ctx.skip('no docker');
  for (const query of ['select 1; commit; drop table orders', 'select 1; rollback; delete from orders']) {
    const e = await runCheck({ id: 'w', title: 'escape', kind: 'sql', target: 'db', query, expect: { op: 'eq', value: 1 } }, t());
    assert.equal(e.ok, false, query);
    assert.match(e.error ?? '', /multiple commands|prepared statement/, query);
  }
  assert.equal(docker('exec', NAME, 'psql', '-U', 'postgres', '-tAc', 'select count(*) from orders'), '250');
});

test('sql: a dropped table is a failure with the database error as evidence', async (ctx) => {
  if (!dockerOk) return ctx.skip('no docker');
  const e = await runCheck({ id: 'm', title: 'missing', kind: 'sql', target: 'db', query: 'select count(*) from nope', expect: { op: 'gte', value: 1 } }, t());
  assert.equal(e.ok, false);
  assert.match(e.error ?? '', /does not exist/);
});

test('exec: runs inside the container and compares output', async (ctx) => {
  if (!dockerOk) return ctx.skip('no docker');
  const e = await runCheck({ id: 'x', title: 'ready', kind: 'exec', target: 'db', cmd: ['pg_isready', '-U', 'postgres', '-h', '127.0.0.1'], stdout: { op: 'matches', value: 'accepting connections' } }, t());
  assert.equal(e.ok, true, e.observed);
  const bad = await runCheck({ id: 'x', title: 'false', kind: 'exec', target: 'db', cmd: ['false'] }, t());
  assert.equal(bad.ok, false);
  assert.equal(bad.observed, 'exit 1');
});
