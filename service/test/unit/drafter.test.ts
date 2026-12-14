import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postgresTarget, TemplateDrafter } from '../../src/agent/drafter.js';

test('the Postgres target version is found however people write it', () => {
  const cases: [string, number | undefined][] = [
    ['Upgrade Postgres to 16', 16],
    ['Update postgres to v16', 16],
    ['update PostgreSQL to version 16', 16],
    ['PostgreSQL 14 -> 16', 16],
    ['Postgres 14 → 16 for the shop db', 16],
    ['move the db to pg16', 16],
    ['Postgres 16', 16],
    ['pg 15 upgrade', 15],
    ['Postgres version 16.4', 16],
    ['upgrade the database to 16', 16],
    ['Upgrade Postgres 14.10 to 16.2', 16],
    ['postgres is slow, 99 queries pile up', undefined],
    ['Fix the login page', undefined],
  ];
  for (const [text, want] of cases) assert.equal(postgresTarget(text), want, text);
});

test('"Update postgres to v16" drafts an automatic version check, not a sign-off', async () => {
  const d = await new TemplateDrafter().draft({ siteId: 's', issueKey: 'MOBL-58', summary: 'Update postgres to v16' });
  assert.equal(d.type, 'verified');
  assert.deepEqual(d.checks.map((c) => c.id), ['pg-version']);
  assert.equal(d.intervalSec, 60);
});
