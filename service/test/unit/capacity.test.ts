import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CapacityError, SandboxManager, memoryLastUsed } from '../../src/sandbox/manager.js';

const H = 60 * 60 * 1000;

function setup(ages: Record<string, number>, now = 1000 * H) {
  const lastUsed = memoryLastUsed();
  for (const [site, hoursAgo] of Object.entries(ages)) lastUsed.set(site, now - hoursAgo * H);
  const evicted: string[] = [];
  const removed: string[] = [];
  const m = new SandboxManager({
    lastUsed, now: () => now, maxSandboxes: 2, ttlMs: 72 * H, evictIdleMs: 24 * H,
    onEvicted: (s) => evicted.push(s),
    docker: async (args) => { if (args[0] === 'rm') removed.push(args.at(-2)!); return ''; },
  });
  return { m, lastUsed, evicted, removed };
}

test('a free slot needs nothing removed', async () => {
  const { m, evicted, removed } = setup({ a: 30 });
  await m.makeRoom();
  assert.deepEqual([evicted, removed], [[], []]);
});

test('when full, an expired sandbox goes first and is not reported as evicted', async () => {
  const { m, lastUsed, evicted } = setup({ a: 80, b: 30 });
  await m.makeRoom();
  assert.deepEqual(lastUsed.all().map((x) => x.siteId), ['b']);
  assert.deepEqual(evicted, []);
});

test('when full and nothing expired, the sandbox idle longest is wiped', async () => {
  const { m, lastUsed, evicted } = setup({ a: 30, b: 50 });
  await m.makeRoom();
  assert.deepEqual(lastUsed.all().map((x) => x.siteId), ['a']);
  assert.deepEqual(evicted, ['b']);
});

test('sandboxes in use within the last day are never wiped', async () => {
  const { m, lastUsed, evicted } = setup({ a: 2, b: 23 });
  await assert.rejects(m.makeRoom(), CapacityError);
  assert.equal(lastUsed.all().length, 2);
  assert.deepEqual(evicted, []);
});
