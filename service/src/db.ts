// One SQLite database for everything, so a contract's state change and the
// Jira update it causes are written in the same transaction.
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

export function openDb(path = ':memory:'): Db {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  return db;
}

/** Stores accept a shared database, or a path for a private one (tests). */
export function dbOf(x: Db | string | undefined): Db {
  return typeof x === 'string' || x === undefined ? openDb(x) : x;
}

/**
 * Runs `fn` in one transaction. Nested calls join the outer transaction.
 * `fn` must be synchronous: node:sqlite is, and an await inside would let
 * other work interleave with an open transaction.
 */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
