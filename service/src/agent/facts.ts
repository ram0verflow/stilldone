// Reads what a site's sandbox has right now, so drafts only name things that
// exist. Connects as the read-only role, like the checks.
import pg from 'pg';
import type { TargetResolver } from '../contract/runners.js';
import { TARGETS, type SandboxFacts } from './drafter.js';

/** Routes the template app serves (sandbox/bin/http-handler). */
export const TEMPLATE_ROUTES = ['/', '/health', '/orders/count'];
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export async function readFacts(targets: TargetResolver): Promise<SandboxFacts> {
  const facts: SandboxFacts = { tables: [], routes: TEMPLATE_ROUTES, backups: true };
  const client = new pg.Client({ ...targets.pgConfig(TARGETS.db), connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 5000 });
  try {
    await client.connect();
    const t = await client.query<{ name: string }>("select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1");
    facts.tables = t.rows.map((r) => r.name).filter((n) => IDENT.test(n));
    const v = await client.query<{ v: number }>("select current_setting('server_version_num')::int / 10000 as v");
    if (v.rows[0]) facts.pgMajor = Number(v.rows[0].v);
    // Exact counts, for "no rows lost" checks; sandbox tables are small. A
    // table the reader can't count just gets a "has rows" check.
    facts.rowCounts = {};
    for (const name of facts.tables.slice(0, 20)) {
      const c = await client.query<{ n: string }>(`select count(*) as n from public."${name}"`).catch(() => undefined);
      if (c?.rows[0]) facts.rowCounts[name] = Number(c.rows[0].n);
    }
  } catch {
    // A stopped database still gets a draft; it just can't suggest tables.
  } finally {
    await client.end().catch(() => {});
  }
  return facts;
}
