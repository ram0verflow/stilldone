import { isRole, type Role } from '../agent/roles.js';
import { randomUUID } from 'node:crypto';
import { dbOf, type Db } from '../db.js';
import { TERMINAL, type A2ATask, type TaskState } from './types.js';

/** What we remember about a task besides its A2A shape. */
export interface TaskRecord {
  task: A2ATask;
  /** Jira site (cloudId) the task belongs to. Tasks never cross sites. */
  siteId: string;
  issueKey?: string;
  /** The contract id this task drafted or verified, if any. */
  contractId?: string;
  updatedAt: string;
}

/**
 * A conversation with the agent about one work item. Context ids are ours:
 * random UUIDs, only ever handed to the Jira site that started the
 * conversation, so a follow-up message finds its context by (id, site) alone.
 * Follow-up chat messages don't say who sent them, so the user is the one
 * recorded when the conversation started.
 */
export interface ContextRecord {
  id: string;
  siteId: string;
  userAccountId: string;
  issueKey?: string;
  summary?: string;
  description?: string;
  /** Which teammate the conversation is with; none for the generalist. */
  role?: Role;
  createdAt: string;
}

/** Tasks and contexts. Jira's rules: one active task per context, a terminal task is never reused. */
export class TaskStore {
  readonly db: Db;

  constructor(db?: Db | string) {
    this.db = dbOf(db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contexts (
        id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        user_account_id TEXT NOT NULL,
        issue_key TEXT,
        summary TEXT,
        description TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        site_id TEXT NOT NULL,
        issue_key TEXT,
        contract_id TEXT,
        state TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_by_context ON tasks(context_id, updated_at);
      CREATE INDEX IF NOT EXISTS tasks_by_state ON tasks(state);
      CREATE TABLE IF NOT EXISTS pending_drafts (
        task_id TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
    `);
    // Added with the specialist agents; older databases get the column here.
    const cols = this.db.prepare('PRAGMA table_info(contexts)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'role')) this.db.exec('ALTER TABLE contexts ADD COLUMN role TEXT');
  }

  newContext(c: Omit<ContextRecord, 'id'>): ContextRecord {
    const ctx: ContextRecord = { id: randomUUID(), ...c };
    this.db.prepare('INSERT INTO contexts (id, site_id, user_account_id, issue_key, summary, description, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.id, ctx.siteId, ctx.userAccountId, ctx.issueKey ?? null, ctx.summary ?? null, ctx.description ?? null, ctx.role ?? null, ctx.createdAt);
    return ctx;
  }

  /** A context, only for the site it belongs to. */
  context(id: string, siteId: string): ContextRecord | undefined {
    const r = this.db.prepare('SELECT * FROM contexts WHERE id = ? AND site_id = ?').get(id, siteId) as
      | { id: string; site_id: string; user_account_id: string; issue_key: string | null; summary: string | null; description: string | null; role?: string | null; created_at: string }
      | undefined;
    if (!r) return undefined;
    const c: ContextRecord = { id: r.id, siteId: r.site_id, userAccountId: r.user_account_id, createdAt: r.created_at };
    if (r.issue_key) c.issueKey = r.issue_key;
    if (r.summary) c.summary = r.summary;
    if (r.description) c.description = r.description;
    if (isRole(r.role)) c.role = r.role;
    return c;
  }

  put(r: TaskRecord): void {
    this.db.prepare(`
      INSERT INTO tasks (id, context_id, site_id, issue_key, contract_id, state, body, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, body = excluded.body,
        contract_id = COALESCE(excluded.contract_id, tasks.contract_id), updated_at = excluded.updated_at
    `).run(r.task.id, r.task.contextId, r.siteId, r.issueKey ?? null, r.contractId ?? null, r.task.status.state, JSON.stringify(r.task), r.updatedAt);
  }

  /** A task, only for the site that owns it. */
  get(id: string, siteId: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND site_id = ?').get(id, siteId) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** The newest task in a context. */
  latestInContext(contextId: string, siteId: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE context_id = ? AND site_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get(contextId, siteId) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** Tasks left mid-flight, e.g. by a restart. */
  inState(state: TaskState): TaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE state = ?').all(state) as unknown as Row[];
    return rows.map(fromRow);
  }

  /** A draft waiting for approval survives restarts. */
  setPending(taskId: string, value: unknown): void {
    this.db.prepare('INSERT INTO pending_drafts (task_id, body) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET body = excluded.body')
      .run(taskId, JSON.stringify(value));
  }

  getPending<T>(taskId: string): T | undefined {
    const row = this.db.prepare('SELECT body FROM pending_drafts WHERE task_id = ?').get(taskId) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as T) : undefined;
  }

  clearPending(taskId: string): void {
    this.db.prepare('DELETE FROM pending_drafts WHERE task_id = ?').run(taskId);
  }

  purgeSite(siteId: string): void {
    this.db.prepare('DELETE FROM pending_drafts WHERE task_id IN (SELECT id FROM tasks WHERE site_id = ?)').run(siteId);
    this.db.prepare('DELETE FROM tasks WHERE site_id = ?').run(siteId);
    this.db.prepare('DELETE FROM contexts WHERE site_id = ?').run(siteId);
  }

  static isActive(state: TaskState): boolean {
    return !TERMINAL.has(state);
  }
}

interface Row {
  id: string; context_id: string; site_id: string; issue_key: string | null; contract_id: string | null; state: string; body: string; updated_at: string;
}

function fromRow(r: Row): TaskRecord {
  const rec: TaskRecord = { task: JSON.parse(r.body) as A2ATask, siteId: r.site_id, updatedAt: r.updated_at };
  if (r.issue_key) rec.issueKey = r.issue_key;
  if (r.contract_id) rec.contractId = r.contract_id;
  return rec;
}
