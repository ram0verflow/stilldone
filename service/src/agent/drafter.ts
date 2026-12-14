// Turns a Jira work item into a draft outcome contract for a person to approve.
// TemplateDrafter is deterministic and needs no AI, so judges see the same
// result every time. An LLM drafter can implement the same interface later.
import type { Check, Contract, DoneType } from '../contract/types.js';

export interface DraftInput {
  siteId: string;
  issueKey: string;
  summary: string;
  description?: string;
  /** Extra instructions from the person, e.g. a reply asking for a change. */
  notes?: string[];
}

export type Draft = Pick<Contract, 'outcome' | 'type' | 'checks' | 'intervalSec'> & {
  /** Plain-words reasons for each check, shown with the draft. */
  why: string[];
};

export interface Drafter {
  draft(input: DraftInput): Promise<Draft>;
}

/** Sandbox targets every template site has. See docs/SANDBOX.md. */
export const TARGETS = { db: 'db', app: 'app' } as const;

export class TemplateDrafter implements Drafter {
  async draft(input: DraftInput): Promise<Draft> {
    const text = [input.summary, input.description ?? '', ...(input.notes ?? [])].join('\n');
    const lower = text.toLowerCase();
    const checks: Check[] = [];
    const why: string[] = [];
    const add = (c: Check, reason: string) => {
      if (!checks.some((x) => x.id === c.id)) { checks.push(c); why.push(reason); }
    };

    const pg = postgresTarget(text);
    if (pg) {
      const v = pg;
      add({ id: 'pg-version', title: `Postgres runs version ${v}`, kind: 'sql', target: TARGETS.db,
        query: "select current_setting('server_version_num')::int / 10000", expect: { op: 'eq', value: v } },
      `The work item asks for Postgres ${v}, so the running server must report major version ${v}.`);
    }

    if (/\b(backups?|restore[sd]?|pg_dump|dump)\b/.test(lower)) {
      add({ id: 'backup-restores', title: 'Latest backup restores into a scratch database', kind: 'exec', target: TARGETS.db,
        cmd: ['/sandbox/bin/verify-restore'], stdout: { op: 'gte', value: 1 }, timeoutMs: 60_000 },
      'A backup only counts if it restores, so the latest dump is restored into a scratch database and its rows are counted.');
    }

    for (const m of text.matchAll(/\btable\s+[`"']?([a-z_][a-z0-9_]{0,62})[`"']?/gi)) {
      const t = m[1]!.toLowerCase();
      add({ id: `rows-${t}`, title: `Table ${t} exists and has rows`, kind: 'sql', target: TARGETS.db,
        query: `select count(*) from ${t}`, expect: { op: 'gte', value: 1 } },
      `The work item names table ${t}, so it must exist and not be empty.`);
    }

    const pathMatch = /(?:^|\s)(\/[a-z0-9._~\/-]*)/i.exec(text);
    if (/\b(api|endpoint|service|site|web ?app|health|uptime|available|reachable)\b/.test(lower)) {
      const path = pathMatch?.[1] && pathMatch[1].length > 1 ? pathMatch[1] : '/health';
      const ms = /(\d{2,5})\s*ms\b/i.exec(text);
      const c: Check = { id: `http-${slug(path)}`, title: `App answers ${path} with 200`, kind: 'http', target: TARGETS.app, path, expectStatus: 200 };
      if (ms) c.maxLatencyMs = Number(ms[1]);
      add(c, ms ? `The app must answer ${path} within ${ms[1]} ms.` : `The app must answer ${path}.`);
    }

    if (/\b(rotate|rotation)\b.*\b(password|credential|secret)s?\b/.test(lower)) {
      add({ id: 'old-password-rejected', title: 'The old database password no longer works', kind: 'exec', target: TARGETS.db,
        cmd: ['/sandbox/bin/check-old-password-rejected'], expectExit: 0 },
      'A rotation is only done if the old password is refused.');
    }

    let type: DoneType = 'verified';
    if (checks.length === 0) {
      type = 'attested';
      add({ id: 'sign-off', title: 'A person confirms the outcome', kind: 'attestation', validForDays: 30 },
        'Nothing in the work item can be checked automatically, so a person signs off, and the sign-off expires after 30 days.');
    }

    return { outcome: input.summary.trim(), type, checks, why, intervalSec: type === 'attested' ? 3600 : 60 };
  }
}

/**
 * The Postgres major version a work item asks for, in the ways people write
 * it: "Upgrade Postgres to 16", "Update postgres to v16", "PostgreSQL 14 -> 16",
 * "move the db to pg16", "Postgres version 16". Only 9.x and 10+ majors count.
 */
export function postgresTarget(text: string): number | undefined {
  const names = String.raw`(?:postgre(?:s|sql)|pg)`;
  const ver = String.raw`v?(?:ersion\s*)?(\d{2})(?:\.\d+)*\b`;
  const patterns = [
    // an upgrade with a target: "postgres ... to 16", "postgres 14 -> 16"
    new RegExp(String.raw`\b${names}\b[^\n]{0,40}?(?:\bto\b|→|->)\s*(?:${names}\s*)?${ver}`, 'i'),
    // the version right after the name: "Postgres 16", "pg16", "postgres v16"
    new RegExp(String.raw`\b${names}\s*${ver}`, 'i'),
    // the database named first: "upgrade the database to 16"
    new RegExp(String.raw`\b(?:upgrade|update|move|migrate)\b[^\n]{0,40}?\b(?:database|db)\b[^\n]{0,20}?\bto\s*(?:${names}\s*)?${ver}`, 'i'),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    const v = m ? Number(m[1]) : NaN;
    if (v >= 10 && v <= 30) return v;
  }
  return undefined;
}

function slug(s: string): string {
  return s.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'root';
}

/** The draft in plain words, as shown to the person in Jira. */
export function renderDraft(issueKey: string, d: Draft): string {
  const kind = { verified: 'Verified (checked automatically)', measured: 'Measured (threshold over time)', attested: 'Attested (a person signs off)' }[d.type];
  const lines = [
    `Here is what "done" will mean for ${issueKey}:`,
    '',
    `Outcome: ${d.outcome}`,
    `Type of done: ${kind}`,
    '',
    ...d.checks.map((c, i) => `${i + 1}. ${c.title}. ${d.why[i] ?? ''}`.trim()),
    '',
    `I'll re-check every ${d.intervalSec >= 3600 ? `${d.intervalSec / 3600} h` : `${d.intervalSec} s`} after Done, and reopen ${issueKey} with evidence if it stops being true.`,
    d.type === 'attested'
      ? 'Reply "approve" to sign off now, or tell me how this could be checked automatically.'
      : 'Reply "approve" to start, or tell me what to change.',
  ];
  return lines.join('\n');
}
