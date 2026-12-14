// Writes to Jira that happen long after a request (a reopen at 3 a.m.) need a
// fresh app token. Forge only hands tokens to us on requests, so the Forge
// app's scheduled trigger calls /atlassian/tick every few minutes with a
// system token, and we drain this outbox then.
import { DatabaseSync } from 'node:sqlite';

export type OutboxOp =
  | { kind: 'comment'; issueKey: string; text: string }
  | { kind: 'reopen'; issueKey: string; text: string }
  | { kind: 'close'; issueKey: string; text: string };

export interface OutboxItem { id: number; siteId: string; op: OutboxOp; attempts: number; createdAt: string }

export class Outbox {
  private db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        op TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        done_at TEXT
      );
    `);
  }
  add(siteId: string, op: OutboxOp, at = new Date().toISOString()): void {
    this.db.prepare('INSERT INTO outbox (site_id, op, created_at) VALUES (?, ?, ?)').run(siteId, JSON.stringify(op), at);
  }
  pending(siteId: string, limit = 20): OutboxItem[] {
    const rows = this.db.prepare(`SELECT * FROM outbox WHERE site_id = ? AND done_at IS NULL AND attempts < 5 ORDER BY id LIMIT ?`)
      .all(siteId, limit) as { id: number; site_id: string; op: string; attempts: number; created_at: string }[];
    return rows.map((r) => ({ id: r.id, siteId: r.site_id, op: JSON.parse(r.op) as OutboxOp, attempts: r.attempts, createdAt: r.created_at }));
  }
  done(id: number, at = new Date().toISOString()): void {
    this.db.prepare('UPDATE outbox SET done_at = ? WHERE id = ?').run(at, id);
  }
  failed(id: number, error: string): void {
    this.db.prepare('UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?').run(error.slice(0, 500), id);
  }
}
