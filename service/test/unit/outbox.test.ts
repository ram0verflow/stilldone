// The Jira outbox and client: ordering, superseding, leases, resuming after a
// partial send, backoff, and choosing the right transitions.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adf, drainOutbox, JiraClient } from '../../src/jira/client.js';
import { Outbox } from '../../src/jira/outbox.js';

interface FakeIssue { status: string; category: string }

/** A fake Jira: one work item per key, a workflow, and a call log. */
function fakeJira(issues: Record<string, FakeIssue>, opts: { failComments?: number; transitions?: { id: string; name: string; to: string; category: string }[] } = {}) {
  const calls: string[] = [];
  let failComments = opts.failComments ?? 0;
  const transitions = opts.transitions ?? [
    { id: '11', name: 'Start', to: 'In Progress', category: 'indeterminate' },
    { id: '21', name: "Won't Do", to: "Won't Do", category: 'done' },
    { id: '31', name: 'Reopen', to: 'Reopened', category: 'new' },
    { id: '41', name: 'Done', to: 'Done', category: 'done' },
  ];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const key = decodeURIComponent(url.pathname.split('/issue/')[1]!.split('/')[0]!);
    const issue = issues[key]!;
    if (method === 'GET' && url.pathname.endsWith('/transitions')) {
      return Response.json({ transitions: transitions.map((t) => ({ id: t.id, name: t.name, to: { name: t.to, statusCategory: { key: t.category } } })) });
    }
    if (method === 'GET') return Response.json({ fields: { status: { name: issue.status, statusCategory: { key: issue.category } } } });
    if (url.pathname.endsWith('/transitions')) {
      const id = (JSON.parse(String(init!.body)) as { transition: { id: string } }).transition.id;
      const t = transitions.find((x) => x.id === id)!;
      issue.status = t.to; issue.category = t.category;
      calls.push(`${key} -> ${t.to}`);
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/comment')) {
      if (failComments > 0) { failComments--; return new Response('busy', { status: 503 }); }
      calls.push(`${key} comment`);
      return Response.json({});
    }
    return new Response(null, { status: 404 });
  };
  return { calls, jira: new JiraClient({ cloudId: 's', token: 't', fetchFn }) };
}

test('reopen and close move the work item once, then comment with what happened', async () => {
  const issues = { 'OPS-1': { status: 'Done', category: 'done' } };
  const { calls, jira } = fakeJira(issues);
  const o = new Outbox();
  o.add('s', 'OPS-1', 'reopen', 'broke');
  await drainOutbox(o, 's', jira);
  assert.deepEqual(calls, ['OPS-1 -> Reopened', 'OPS-1 comment']);
  o.add('s', 'OPS-1', 'close', 'holds again');
  await drainOutbox(o, 's', jira);
  assert.deepEqual(calls.slice(2), ['OPS-1 -> Done', 'OPS-1 comment'], "closes with Done, never Won't Do");
});

test('a work item that is not done is not "reopened" backwards', async () => {
  // Audit M6: a contract verified at approval left the work item In Progress; a break moved it back to Reopened.
  const issues = { 'OPS-2': { status: 'In Progress', category: 'indeterminate' } };
  const { calls, jira } = fakeJira(issues);
  const o = new Outbox();
  o.add('s', 'OPS-2', 'reopen', 'broke');
  await drainOutbox(o, 's', jira);
  assert.deepEqual(calls, ['OPS-2 comment']);
  assert.equal(issues['OPS-2'].status, 'In Progress');
});

test('a newer change supersedes an older one that has not started', async () => {
  const issues = { 'OPS-3': { status: 'In Progress', category: 'indeterminate' } };
  const { calls, jira } = fakeJira(issues);
  const o = new Outbox();
  o.add('s', 'OPS-3', 'reopen', 'broke');
  o.add('s', 'OPS-3', 'close', 'holds again');
  assert.equal(o.pending('s').length, 1);
  await drainOutbox(o, 's', jira);
  assert.deepEqual(calls, ['OPS-3 -> Done', 'OPS-3 comment']);
});

test('two drains at once never send the same item twice', async () => {
  // Audit H6: a retried scheduled trigger drained the same rows again.
  const issues = { 'OPS-4': { status: 'Done', category: 'done' }, 'OPS-5': { status: 'Done', category: 'done' } };
  const { calls, jira } = fakeJira(issues);
  const o = new Outbox();
  o.add('s', 'OPS-4', 'reopen', 'a');
  o.add('s', 'OPS-5', 'reopen', 'b');
  await Promise.all([drainOutbox(o, 's', jira), drainOutbox(o, 's', jira)]);
  assert.equal(calls.filter((c) => c.endsWith('comment')).length, 2);
  assert.equal(calls.filter((c) => c.includes('->')).length, 2);
});

test('a failed comment is retried later without moving the work item again', async () => {
  let now = 1_000_000;
  const issues = { 'OPS-6': { status: 'Done', category: 'done' } };
  const { calls, jira } = fakeJira(issues, { failComments: 1 });
  const o = new Outbox(undefined, () => now);
  o.add('s', 'OPS-6', 'reopen', 'broke');
  const first = await drainOutbox(o, 's', jira);
  assert.deepEqual(first, { sent: 0, failed: 1 });
  assert.deepEqual(calls, ['OPS-6 -> Reopened']);
  assert.deepEqual(await drainOutbox(o, 's', jira), { sent: 0, failed: 0 }, 'backs off');
  now += 31_000;
  assert.deepEqual(await drainOutbox(o, 's', jira), { sent: 1, failed: 0 });
  assert.deepEqual(calls, ['OPS-6 -> Reopened', 'OPS-6 comment'], 'moved once, commented once');
});

test("one work item's changes go out in order", async () => {
  const issues = { 'OPS-7': { status: 'Done', category: 'done' } };
  const { calls, jira } = fakeJira(issues);
  const o = new Outbox();
  o.add('s', 'OPS-7', 'comment', 'first');
  o.add('s', 'OPS-7', 'reopen', 'second');
  await drainOutbox(o, 's', jira);
  await drainOutbox(o, 's', jira);
  assert.deepEqual(calls, ['OPS-7 comment', 'OPS-7 -> Reopened', 'OPS-7 comment']);
});

test('no suitable transition is said plainly in the comment', async () => {
  const issues = { 'OPS-8': { status: 'Open', category: 'new' } };
  const { jira } = fakeJira(issues, { transitions: [{ id: '21', name: "Won't Do", to: "Won't Do", category: 'done' }] });
  assert.match(await jira.close('OPS-8'), /couldn't move OPS-8 to done/);
});

test('comments become paragraphs and a bullet list, without empty paragraphs', () => {
  const doc = adf('Still Done: it broke.\nOutcome: X\n\n- FAIL a\n- PASS b\n\nMoved K-1.') as { content: { type: string; content?: { type: string }[] }[] };
  assert.deepEqual(doc.content.map((n) => n.type), ['paragraph', 'paragraph', 'bulletList', 'paragraph']);
  assert.equal(doc.content[2]?.content?.length, 2);
});
