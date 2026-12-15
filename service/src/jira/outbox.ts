// Writes to Jira that happen long after a request (a reopen at 3 a.m.) need a
// fresh app token, and Forge only hands tokens to us on requests. So changes
// are queued here, in the same database transaction as the state change that
// caused them, and sent whenever a request brings a system token: the Forge
// scheduled trigger every few minutes, or any agent request in between.
//
// Delivery rules:
// - one item per work item at a time, oldest first, so a reopen can never land
//   after the close that followed it;
// - a new item replaces older ones for the same work item that haven't started;
// - an item is claimed with a lease, so two drains never send it twice;
// - steps (move the work item, then comment) are recorded as they succeed, so a
//   retry resumes where it stopped;
// - failures back off (30 s, 1 min, 2 min, ... 1 h); after 2 days an item is
//   given up and logged, never silently dropped earlier;
// - addCoalesced() (used for parent work items) sends the first change at
//   once and holds later ones until a window has passed since it, so a flapping
//   child reopens its parent once instead of flooding everyone watching it.
import { dbOf, tx, type Db } from '../db.js';

export type OutboxKind = 'reopen' | 'close' | 'comment';

export interface OutboxItem {
  id: number;
  siteId: string;
  issueKey: string;
  kind: OutboxKind;
  text: string;
  attempts: number;
  /** Set once the work item was moved (or found already in place). */
  moved?: string;
  createdAt: string;
}

const LEASE_MS = 60_000;
const GIVE_UP_MS = 2 * 24 * 60 * 60 * 1000;

export class Outbox {
  readonly db: Db;

  constructor(db?: Db | string, private now: () => number = Date.now) {
    this.db = dbOf(db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        site_id TEXT NOT NULL,
        issue_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        claimed_until INTEGER NOT NULL DEFAULT 0,
        moved TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(site_id, state, issue_key, id);
      CREATE TABLE IF NOT EXISTS outbox_bursts (
        site_id TEXT NOT NULL,
        issue_key TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        PRIMARY KEY (site_id, issue_key)
      );
    `);
  }

  /**
   * Queues a change. Older pending items for the same work item that haven't
   * started are superseded: only the latest desired state matters.
   */
  add(siteId: string, issueKey: string, kind: OutboxKind, text: string, notBefore = 0): void {
    tx(this.db, () => {
      if (kind !== 'comment') {
        this.db.prepare(`
          UPDATE outbox SET state = 'superseded'
          WHERE site_id = ? AND issue_key = ? AND state = 'pending' AND kind != 'comment'
            AND moved IS NULL AND claimed_until < ?
        `).run(siteId, issueKey, this.now());
      }
      this.db.prepare('INSERT INTO outbox (site_id, issue_key, kind, text, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(siteId, issueKey, kind, text, notBefore, this.now());
    });
  }

  /**
   * Like add(), but at most one change per `windowMs` reaches the work item:
   * the first goes out at once, later ones wait until the window since it has
   * passed, and replace each other meanwhile, so only the latest is sent.
   */
  addCoalesced(siteId: string, issueKey: string, kind: OutboxKind, text: string, windowMs: number): void {
    tx(this.db, () => {
      const now = this.now();
      const b = this.db.prepare('SELECT started_at FROM outbox_bursts WHERE site_id = ? AND issue_key = ?').get(siteId, issueKey) as { started_at: number } | undefined;
      if (b && now - b.started_at < windowMs) {
        // A held comment-only change is replaced by the next one too.
        this.db.prepare(`
          UPDATE outbox SET state = 'superseded'
          WHERE site_id = ? AND issue_key = ? AND state = 'pending' AND moved IS NULL AND claimed_until < ? AND next_attempt_at >= ?
        `).run(siteId, issueKey, now, b.started_at + windowMs);
        this.add(siteId, issueKey, kind, text, b.started_at + windowMs);
        return;
      }
      this.db.prepare(`
        INSERT INTO outbox_bursts (site_id, issue_key, started_at) VALUES (?, ?, ?)
        ON CONFLICT(site_id, issue_key) DO UPDATE SET started_at = excluded.started_at
      `).run(siteId, issueKey, now);
      this.add(siteId, issueKey, kind, text);
    });
  }

  /** Claims the oldest ready item of each work item on the site, up to `limit`. */
  claim(siteId: string, limit = 10): OutboxItem[] {
    return tx(this.db, () => {
      const now = this.now();
      const rows = this.db.prepare(`
        SELECT o.* FROM outbox o
        JOIN (SELECT issue_key, min(id) AS id FROM outbox WHERE site_id = ? AND state = 'pending' GROUP BY issue_key) f ON f.id = o.id
        WHERE o.next_attempt_at <= ? AND o.claimed_until < ?
        ORDER BY o.id LIMIT ?
      `).all(siteId, now, now, limit) as unknown as Row[];
      for (const r of rows) this.db.prepare('UPDATE outbox SET claimed_until = ? WHERE id = ?').run(now + LEASE_MS, r.id);
      return rows.map(fromRow);
    });
  }

  /** Records that the work item was moved (or needed no move). */
  moved(id: number, result: string): void {
    this.db.prepare('UPDATE outbox SET moved = ? WHERE id = ?').run(result, id);
  }

  done(id: number): void {
    this.db.prepare("UPDATE outbox SET state = 'done', claimed_until = 0 WHERE id = ?").run(id);
  }

  failed(id: number, error: string): void {
    const row = this.db.prepare('SELECT attempts, created_at FROM outbox WHERE id = ?').get(id) as { attempts: number; created_at: number } | undefined;
    if (!row) return;
    const now = this.now();
    if (now - row.created_at > GIVE_UP_MS) {
      this.db.prepare("UPDATE outbox SET state = 'dead', last_error = ?, claimed_until = 0 WHERE id = ?").run(error.slice(0, 500), id);
      console.error(`outbox item ${id} given up after 2 days: ${error}`);
      return;
    }
    const backoff = Math.min(30_000 * 2 ** row.attempts, 60 * 60_000);
    this.db.prepare('UPDATE outbox SET attempts = attempts + 1, last_error = ?, next_attempt_at = ?, claimed_until = 0 WHERE id = ?')
      .run(error.slice(0, 500), now + backoff, id);
  }

  /** Items not yet sent, for tests and the panel. */
  pending(siteId: string): OutboxItem[] {
    const rows = this.db.prepare("SELECT * FROM outbox WHERE site_id = ? AND state = 'pending' ORDER BY id").all(siteId) as unknown as Row[];
    return rows.map(fromRow);
  }

  purgeSite(siteId: string): void {
    this.db.prepare('DELETE FROM outbox WHERE site_id = ?').run(siteId);
    this.db.prepare('DELETE FROM outbox_bursts WHERE site_id = ?').run(siteId);
  }
}

interface Row {
  id: number; site_id: string; issue_key: string; kind: OutboxKind; text: string; attempts: number; moved: string | null; created_at: number;
}

function fromRow(r: Row): OutboxItem {
  const item: OutboxItem = {
    id: r.id, siteId: r.site_id, issueKey: r.issue_key, kind: r.kind, text: r.text, attempts: r.attempts,
    createdAt: new Date(r.created_at).toISOString(),
  };
  if (r.moved !== null) item.moved = r.moved;
  return item;
}
