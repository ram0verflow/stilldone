import { dbOf, type Db } from './db.js';
import type { LastUsedStore } from './sandbox/manager.js';

/** One Jira site that installed the app. Follows Atlassian's recommended jiraInstallations schema. */
export interface Installation {
  cloudId: string;
  installationId: string;
  installerAccountId?: string;
  baseUrl?: string;
  installedAt: string;
  /** Set when the app is uninstalled; the sandbox is torn down then. */
  removedAt?: string;
}

export class InstallationStore {
  readonly db: Db;

  constructor(db?: Db | string) {
    this.db = dbOf(db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jira_installations (
        cloud_id TEXT PRIMARY KEY,
        installation_id TEXT NOT NULL,
        installer_account_id TEXT,
        base_url TEXT,
        installed_at TEXT NOT NULL,
        removed_at TEXT
      );
    `);
  }

  upsert(i: Installation): void {
    this.db.prepare(`
      INSERT INTO jira_installations (cloud_id, installation_id, installer_account_id, base_url, installed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(cloud_id) DO UPDATE SET installation_id = excluded.installation_id,
        installer_account_id = excluded.installer_account_id,
        base_url = COALESCE(excluded.base_url, jira_installations.base_url),
        installed_at = excluded.installed_at, removed_at = NULL
    `).run(i.cloudId, i.installationId, i.installerAccountId ?? null, i.baseUrl ?? null, i.installedAt);
  }

  get(cloudId: string): Installation | undefined {
    const r = this.db.prepare('SELECT * FROM jira_installations WHERE cloud_id = ?').get(cloudId) as
      | { cloud_id: string; installation_id: string; installer_account_id: string | null; base_url: string | null; installed_at: string; removed_at: string | null }
      | undefined;
    if (!r) return undefined;
    const i: Installation = { cloudId: r.cloud_id, installationId: r.installation_id, installedAt: r.installed_at };
    if (r.installer_account_id) i.installerAccountId = r.installer_account_id;
    if (r.base_url) i.baseUrl = r.base_url;
    if (r.removed_at) i.removedAt = r.removed_at;
    return i;
  }

  /** Active only when installed and not removed. */
  isActive(cloudId: string): boolean {
    const i = this.get(cloudId);
    return !!i && !i.removedAt;
  }

  markRemoved(cloudId: string, at: string): void {
    this.db.prepare('UPDATE jira_installations SET removed_at = ? WHERE cloud_id = ?').run(at, cloudId);
  }
}

/** The installed trigger sends `context` as an ARI: ari:cloud:jira::site/{cloudId}. */
export function cloudIdFromAri(ari: string): string | undefined {
  const m = /^ari:cloud:jira::site\/([0-9a-fA-F-]{8,})$/.exec(ari);
  return m?.[1];
}

/** When each site last used its sandbox, kept in the database so restarts don't reset it. */
export function sandboxUsage(db: Db): LastUsedStore {
  db.exec('CREATE TABLE IF NOT EXISTS sandbox_usage (site_id TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
  return {
    get: (siteId) => (db.prepare('SELECT last_used_at AS at FROM sandbox_usage WHERE site_id = ?').get(siteId) as { at: number } | undefined)?.at,
    set: (siteId, at) => { db.prepare('INSERT INTO sandbox_usage (site_id, last_used_at) VALUES (?, ?) ON CONFLICT(site_id) DO UPDATE SET last_used_at = excluded.last_used_at').run(siteId, at); },
    delete: (siteId) => { db.prepare('DELETE FROM sandbox_usage WHERE site_id = ?').run(siteId); },
    all: () => (db.prepare('SELECT site_id AS siteId, last_used_at AS at FROM sandbox_usage').all() as { siteId: string; at: number }[]),
  };
}
