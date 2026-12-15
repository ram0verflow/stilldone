import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CatalogueDrafter, mentions, postgresTarget, type SandboxFacts } from '../../src/agent/drafter.js';
import { SHOP_FACTS } from '../helpers.js';

const draft = (summary: string, description?: string, facts: SandboxFacts = SHOP_FACTS) =>
  new CatalogueDrafter().draft({ siteId: 's', issueKey: 'K-1', summary, ...(description ? { description } : {}) }, facts);
const ids = async (summary: string, description?: string) => (await draft(summary, description)).checks.map((c) => c.id);

test('the Postgres target version is found however people write it', () => {
  const cases: [string, number | undefined][] = [
    ['Upgrade Postgres to 16', 16],
    ['Update postgres to v16', 16],
    ['update PostgreSQL to version 16', 16],
    ['PostgreSQL 14 -> 16', 16],
    ['Postgres 14 → 16 for the shop db', 16],
    ['move the db to pg16', 16],
    ['Postgres 16', 16],
    ['Postgres version 16.4', 16],
    ['upgrade the database to 16', 16],
    ['Upgrade Postgres 14.10 to 16.2', 16],
    ['postgres is slow, 99 queries pile up', undefined],
    ['Fix the login page', undefined],
  ];
  for (const [text, want] of cases) assert.equal(postgresTarget(text), want, text);
});

test('"Update postgres to v16" drafts an automatic version check', async () => {
  const d = await draft('Update postgres to v16');
  assert.equal(d.type, 'verified');
  assert.deepEqual(d.checks.map((c) => c.id), ['pg-version']);
});

test('checks only name things that exist in the sandbox', async () => {
  // Audit: "table of contents" used to become `select count(*) from of`.
  assert.deepEqual(await ids('Update the table of contents on the docs page'), []);
  // Audit: "Update the site footer copy" used to get a /health check.
  assert.deepEqual(await ids('Update the site footer copy'), []);
  // A real table is found, and quoted as an identifier read from the sandbox.
  const d = await draft('Make sure no orders are lost in the migration');
  assert.deepEqual(d.checks.map((c) => c.id), ['rows-orders']);
  assert.equal(d.checks[0]!.kind === 'sql' && d.checks[0]!.query, 'select count(*) from public."orders"');
  // A table the sandbox doesn't have is never checked.
  assert.deepEqual(await ids('Keep every row in table invoices'), []);
});

test('nothing the ticket says becomes a URL', async () => {
  // Audit C3: a path like //169.254.169.254/... turned into a request to the cloud metadata service.
  assert.deepEqual(await ids('The API must answer //169.254.169.254/latest/meta-data/iam'), ['http-health']);
  const d = await draft('Shop API health endpoint answers within 500 ms');
  assert.deepEqual(d.checks.map((c) => [c.id, c.kind === 'http' && c.path, c.kind === 'http' && c.maxLatencyMs]), [['http-health', '/health', 500]]);
});

test('negated mentions are left out, not added', async () => {
  assert.deepEqual(await ids('Upgrade Postgres to 16, but do not check the health endpoint'), ['pg-version']);
  assert.deepEqual(await ids('Backups must restore. No need to check orders.'), ['backup-restores']);
});

test('mentions() splits what to add from what to drop', () => {
  const m = mentions('also table orders, and not the health endpoint', SHOP_FACTS);
  assert.deepEqual(m.wanted.map((p) => p.check.id), ['rows-orders']);
  assert.deepEqual(m.unwanted, ['http-health']);
});

test('backups are only offered when the sandbox keeps them', async () => {
  assert.deepEqual(await ids('Nightly backups must restore'), ['backup-restores']);
  const d = await draft('Nightly backups must restore', undefined, { ...SHOP_FACTS, backups: false });
  assert.deepEqual(d.checks, []);
});

test('a table is named in the singular too, but not by "in order to"', async () => {
  assert.deepEqual(await ids('Update postgres to v16', 'keep every order'), ['pg-version', 'rows-orders']);
  assert.deepEqual(await ids('Update postgres to v16', 'in order to speed things up'), ['pg-version']);
  assert.deepEqual(await ids('Fix the order of the menu items'), []);
});

test('leaving out the order count endpoint keeps the orders table (live epic MOBL-68)', async () => {
  const d = await ids('Shop platform ready for the holiday peak',
    "Upgrade Postgres to 16 and keep every order.\nThe shop API health endpoint answers within 300 ms.\nNightly backups must restore.\nDon't bother with the order count endpoint.");
  assert.deepEqual(d.sort(), ['backup-restores', 'http-health', 'pg-version', 'rows-orders']);
});
