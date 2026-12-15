import { dbOf, type Db } from '../db.js';
import type { Contract, Verdict } from './types.js';

/**
 * - unverified: approved, never checked
 * - not_yet: has never held (e.g. "upgrade to 16" before the upgrade)
 * - holding: true right now
 * - suspect: was holding, one check failed; confirmed or cleared next check
 * - broken: was holding, stopped being true (the work item was reopened)
 * - repairing: broken, and a fixer is working on it
 */
export type ContractState = 'unverified' | 'not_yet' | 'holding' | 'suspect' | 'broken' | 'repairing';

export interface ContractStatus {
  contractId: string;
  state: ContractState;
  lastCheckedAt?: string;
  /** When the outcome last went from holding to broken. */
  brokeAt?: string;
  /** Ids of the checks that failed in the latest conclusive verdict. */
  failing: string[];
  /** How many times the contract has been checked. */
  checks: number;
  /** The latest check could not tell (sandbox missing, Docker down). */
  inconclusive?: boolean;
}

/** A verdict as kept in history: consecutive identical results are merged. */
export interface HistoryEntry extends Verdict {
  /** How many consecutive checks gave this result. */
  seen: number;
  lastSeenAt: string;
}

/**
 * Contracts, their state and their history. History keeps one row per change
 * of result (plus a count), so a contract checked every minute for a month
 * stores a handful of rows, not 43,000.
 */
export class ContractStore {
  readonly db: Db;

  constructor(db?: Db | string) {
    this.db = dbOf(db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS contracts (
        id TEXT PRIMARY KEY,
        site_id TEXT NOT NULL,
        issue_key TEXT NOT NULL,
        body TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        next_check_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS contracts_due ON contracts(active, next_check_at);
      CREATE INDEX IF NOT EXISTS contracts_by_issue ON contracts(site_id, issue_key, active);
      CREATE TABLE IF NOT EXISTS status (
        contract_id TEXT PRIMARY KEY REFERENCES contracts(id) ON DELETE CASCADE,
        state TEXT NOT NULL,
        last_checked_at TEXT,
        broke_at TEXT,
        failing TEXT NOT NULL DEFAULT '[]',
        checks INTEGER NOT NULL DEFAULT 0,
        inconclusive INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS verdicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
        at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        seen INTEGER NOT NULL DEFAULT 1,
        holds INTEGER NOT NULL,
        signature TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS verdicts_by_contract ON verdicts(contract_id, id);
    `);
  }

  /** Saves a contract as active and due now. */
  save(c: Contract): void {
    this.db.prepare(`
      INSERT INTO contracts (id, site_id, issue_key, body, active, next_check_at) VALUES (?, ?, ?, ?, 1, 0)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body
    `).run(c.id, c.siteId, c.issueKey, JSON.stringify(c));
    this.db.prepare(`INSERT OR IGNORE INTO status (contract_id, state) VALUES (?, 'unverified')`).run(c.id);
  }

  get(id: string): Contract | undefined {
    const row = this.db.prepare('SELECT body FROM contracts WHERE id = ?').get(id) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as Contract) : undefined;
  }

  isActive(id: string): boolean {
    const row = this.db.prepare('SELECT active FROM contracts WHERE id = ?').get(id) as { active: number } | undefined;
    return row?.active === 1;
  }

  bySite(siteId: string): Contract[] {
    const rows = this.db.prepare('SELECT body FROM contracts WHERE site_id = ? AND active = 1').all(siteId) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Contract);
  }

  /** The active contracts for one work item (at most one after supersede()). */
  forIssue(siteId: string, issueKey: string): Contract[] {
    const rows = this.db.prepare('SELECT body FROM contracts WHERE site_id = ? AND issue_key = ? AND active = 1')
      .all(siteId, issueKey) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Contract);
  }

  countActive(siteId: string): number {
    const r = this.db.prepare('SELECT count(*) AS n FROM contracts WHERE site_id = ? AND active = 1').get(siteId) as { n: number };
    return r.n;
  }

  deactivate(id: string): void {
    this.db.prepare('UPDATE contracts SET active = 0 WHERE id = ?').run(id);
  }

  /** Stops every other active contract for the same work item. */
  supersede(keep: Contract): string[] {
    const old = this.forIssue(keep.siteId, keep.issueKey).filter((c) => c.id !== keep.id).map((c) => c.id);
    for (const id of old) this.deactivate(id);
    return old;
  }

  /**
   * Contracts due for a check, soonest first, at most `perSite` per site so one
   * busy site can't starve the others.
   */
  due(now: Date, limit = 50, perSite = 5): Contract[] {
    const rows = this.db.prepare(`
      SELECT body FROM (
        SELECT body, next_check_at,
               row_number() OVER (PARTITION BY site_id ORDER BY next_check_at) AS n
        FROM contracts WHERE active = 1 AND next_check_at <= ?
      ) WHERE n <= ? ORDER BY next_check_at LIMIT ?
    `).all(now.getTime(), perSite, limit) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Contract);
  }

  /**
   * Makes the site's roll-up contracts due now, after one of their children
   * changed state. Nothing recurses: a parent that changes in turn makes its
   * own parent due on its next check, so even a loop in the hierarchy only
   * means checks on the normal schedule, never a storm.
   */
  recheckRollups(siteId: string, exceptId?: string): number {
    let n = 0;
    for (const c of this.bySite(siteId)) {
      if (c.id === exceptId || !c.checks.some((k) => k.kind === 'children')) continue;
      this.scheduleNext(c.id, 0);
      n++;
    }
    return n;
  }

  scheduleNext(id: string, at: number): void {
    this.db.prepare('UPDATE contracts SET next_check_at = ? WHERE id = ?').run(at, id);
  }

  status(id: string): ContractStatus | undefined {
    const row = this.db.prepare('SELECT * FROM status WHERE contract_id = ?').get(id) as
      | { contract_id: string; state: ContractState; last_checked_at: string | null; broke_at: string | null; failing: string; checks: number; inconclusive: number }
      | undefined;
    if (!row) return undefined;
    const s: ContractStatus = { contractId: row.contract_id, state: row.state, failing: JSON.parse(row.failing) as string[], checks: row.checks };
    if (row.last_checked_at) s.lastCheckedAt = row.last_checked_at;
    if (row.broke_at) s.brokeAt = row.broke_at;
    if (row.inconclusive) s.inconclusive = true;
    return s;
  }

  setStatus(s: ContractStatus): void {
    this.db.prepare(`
      UPDATE status SET state = ?, last_checked_at = ?, broke_at = ?, failing = ?, checks = ?, inconclusive = ? WHERE contract_id = ?
    `).run(s.state, s.lastCheckedAt ?? null, s.brokeAt ?? null, JSON.stringify(s.failing), s.checks, s.inconclusive ? 1 : 0, s.contractId);
  }

  /** Records a verdict, merging it into the latest entry if the result is the same. */
  recordVerdict(v: Verdict): void {
    const sig = signature(v);
    const last = this.db.prepare('SELECT id, signature FROM verdicts WHERE contract_id = ? ORDER BY id DESC LIMIT 1')
      .get(v.contractId) as { id: number; signature: string } | undefined;
    if (last && last.signature === sig) {
      this.db.prepare('UPDATE verdicts SET seen = seen + 1, last_seen_at = ?, body = ? WHERE id = ?').run(v.at, JSON.stringify(v), last.id);
      return;
    }
    this.db.prepare('INSERT INTO verdicts (contract_id, at, last_seen_at, holds, signature, body) VALUES (?, ?, ?, ?, ?, ?)')
      .run(v.contractId, v.at, v.at, v.holds ? 1 : 0, sig, JSON.stringify(v));
  }

  /** Changes of result, newest first. `body` holds the latest verdict of each run. */
  history(contractId: string, limit = 50): HistoryEntry[] {
    const rows = this.db.prepare('SELECT body, seen, last_seen_at FROM verdicts WHERE contract_id = ? ORDER BY id DESC LIMIT ?')
      .all(contractId, limit) as { body: string; seen: number; last_seen_at: string }[];
    return rows.map((r) => ({ ...(JSON.parse(r.body) as Verdict), seen: r.seen, lastSeenAt: r.last_seen_at }));
  }

  /** Whether the contract has ever held. */
  everHeld(contractId: string): boolean {
    const r = this.db.prepare('SELECT 1 AS x FROM verdicts WHERE contract_id = ? AND holds = 1 LIMIT 1').get(contractId);
    return !!r;
  }

  /** Forgets everything about a site's contracts (uninstall). */
  purgeSite(siteId: string): void {
    this.db.prepare('DELETE FROM contracts WHERE site_id = ?').run(siteId);
  }

  close(): void {
    this.db.close();
  }
}

/** What makes two verdicts "the same result" for history. */
function signature(v: Verdict): string {
  if (v.inconclusive) return 'inconclusive';
  // Pass/fail per check, not the observed values: a latency that moves from
  // 31 ms to 33 ms is the same result.
  return JSON.stringify(v.evidence.map((e) => [e.checkId, e.ok]));
}
