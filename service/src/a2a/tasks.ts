import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { TERMINAL, type A2ATask, type TaskState } from './types.js';

/** What we remember about a task besides its A2A shape. */
export interface TaskRecord {
  task: A2ATask;
  /** Jira site (cloudId) the task belongs to. Tasks never cross sites. */
  siteId: string;
  /** The Jira user the context is private to. */
  userAccountId: string;
  issueKey?: string;
  /** The contract id this task drafted or repairs, if any. */
  contractId?: string;
  updatedAt: string;
}

/**
 * Tasks and contexts, scoped by site and user. Jira's rule: one active task
 * per context, and a terminal task is never reused.
 */
export class TaskStore {
  private db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        context_id TEXT NOT NULL,
        site_id TEXT NOT NULL,
        user_account_id TEXT NOT NULL,
        issue_key TEXT,
        contract_id TEXT,
        state TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_by_context ON tasks(context_id, updated_at);
      CREATE INDEX IF NOT EXISTS tasks_by_contract ON tasks(contract_id);
      CREATE TABLE IF NOT EXISTS pending_drafts (
        task_id TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
    `);
  }

  newIds(): { taskId: string; contextId: string } {
    return { taskId: randomUUID(), contextId: randomUUID() };
  }

  put(r: TaskRecord): void {
    this.db.prepare(`
      INSERT INTO tasks (id, context_id, site_id, user_account_id, issue_key, contract_id, state, body, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, body = excluded.body,
        contract_id = excluded.contract_id, updated_at = excluded.updated_at
    `).run(r.task.id, r.task.contextId, r.siteId, r.userAccountId, r.issueKey ?? null, r.contractId ?? null,
      r.task.status.state, JSON.stringify(r.task), r.updatedAt);
  }

  /** A task, but only for the site and user that own it. */
  get(id: string, siteId: string, userAccountId?: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND site_id = ?').get(id, siteId) as Row | undefined;
    if (!row || (userAccountId && row.user_account_id !== userAccountId)) return undefined;
    return fromRow(row);
  }

  /** The newest task in a context, for the same site and user. */
  latestInContext(contextId: string, siteId: string, userAccountId: string): TaskRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM tasks WHERE context_id = ? AND site_id = ? AND user_account_id = ?
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(contextId, siteId, userAccountId) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  byContract(contractId: string): TaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE contract_id = ? ORDER BY updated_at').all(contractId) as unknown as Row[];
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

  static isActive(state: TaskState): boolean {
    return !TERMINAL.has(state);
  }
}

interface Row {
  id: string; context_id: string; site_id: string; user_account_id: string;
  issue_key: string | null; contract_id: string | null; state: string; body: string; updated_at: string;
}

function fromRow(r: Row): TaskRecord {
  const rec: TaskRecord = { task: JSON.parse(r.body) as A2ATask, siteId: r.site_id, userAccountId: r.user_account_id, updatedAt: r.updated_at };
  if (r.issue_key) rec.issueKey = r.issue_key;
  if (r.contract_id) rec.contractId = r.contract_id;
  return rec;
}
