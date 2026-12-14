import { DatabaseSync } from 'node:sqlite';
import type { Contract, Verdict } from './types.js';

export type ContractState = 'unverified' | 'holding' | 'broken' | 'repairing';

export interface ContractStatus {
  contractId: string;
  state: ContractState;
  lastCheckedAt?: string;
  /** When the outcome last went from holding to broken. */
  brokeAt?: string;
  /** Ids of the checks that failed in the latest verdict. */
  failing: string[];
}

/** Persistence for contracts, their state and their verdict history. */
export class ContractStore {
  private db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS contracts (
        id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        issue_key TEXT NOT NULL,
        body TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS status (
        contract_id TEXT PRIMARY KEY REFERENCES contracts(id),
        state TEXT NOT NULL,
        last_checked_at TEXT,
        broke_at TEXT,
        failing TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS verdicts (
        contract_id TEXT NOT NULL REFERENCES contracts(id),
        at TEXT NOT NULL,
        holds INTEGER NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS verdicts_by_contract ON verdicts(contract_id, at);
    `);
  }

  save(c: Contract): void {
    this.db.prepare(`
      INSERT INTO contracts (id, site_id, issue_key, body) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body, active = 1
    `).run(c.id, c.siteId, c.issueKey, JSON.stringify(c));
    this.db.prepare(`INSERT OR IGNORE INTO status (contract_id, state) VALUES (?, 'unverified')`).run(c.id);
  }

  get(id: string): Contract | undefined {
    const row = this.db.prepare('SELECT body FROM contracts WHERE id = ?').get(id) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as Contract) : undefined;
  }

  bySite(siteId: string): Contract[] {
    const rows = this.db.prepare('SELECT body FROM contracts WHERE site_id = ? AND active = 1').all(siteId) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Contract);
  }

  deactivate(id: string): void {
    this.db.prepare('UPDATE contracts SET active = 0 WHERE id = ?').run(id);
  }

  /** Active contracts not checked within their interval. */
  due(now: Date): Contract[] {
    const rows = this.db.prepare(`
      SELECT c.body, s.last_checked_at FROM contracts c JOIN status s ON s.contract_id = c.id
      WHERE c.active = 1
    `).all() as { body: string; last_checked_at: string | null }[];
    return rows
      .map((r) => ({ c: JSON.parse(r.body) as Contract, last: r.last_checked_at }))
      .filter(({ c, last }) => !last || now.getTime() - new Date(last).getTime() >= c.intervalSec * 1000)
      .map(({ c }) => c);
  }

  status(id: string): ContractStatus | undefined {
    const row = this.db.prepare('SELECT * FROM status WHERE contract_id = ?').get(id) as
      | { contract_id: string; state: ContractState; last_checked_at: string | null; broke_at: string | null; failing: string }
      | undefined;
    if (!row) return undefined;
    const s: ContractStatus = { contractId: row.contract_id, state: row.state, failing: JSON.parse(row.failing) as string[] };
    if (row.last_checked_at) s.lastCheckedAt = row.last_checked_at;
    if (row.broke_at) s.brokeAt = row.broke_at;
    return s;
  }

  setStatus(s: ContractStatus): void {
    this.db.prepare(`
      UPDATE status SET state = ?, last_checked_at = ?, broke_at = ?, failing = ? WHERE contract_id = ?
    `).run(s.state, s.lastCheckedAt ?? null, s.brokeAt ?? null, JSON.stringify(s.failing), s.contractId);
  }

  recordVerdict(v: Verdict): void {
    this.db.prepare('INSERT INTO verdicts (contract_id, at, holds, body) VALUES (?, ?, ?, ?)')
      .run(v.contractId, v.at, v.holds ? 1 : 0, JSON.stringify(v));
  }

  history(contractId: string, limit = 50): Verdict[] {
    const rows = this.db.prepare('SELECT body FROM verdicts WHERE contract_id = ? ORDER BY at DESC, rowid DESC LIMIT ?')
      .all(contractId, limit) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Verdict);
  }

  close(): void {
    this.db.close();
  }
}
