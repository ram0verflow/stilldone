// Turns a Jira work item into a draft outcome contract for a person to approve.
//
// Checks come from a small catalogue of probes the sandbox actually supports
// (Postgres version, a table has rows, an endpoint answers, the backup
// restores, a person signs off). The text only selects probes and fills their
// slots, and every slot is matched against what exists in the sandbox right
// now: a table must be a real table, a path a real route. So "table of
// contents" can't become `select count(*) from of`, and nothing the ticket says
// is ever pasted into SQL or a URL. When nothing matches, the agent asks
// instead of guessing. No AI: the same ticket always gets the same draft.
import { publicUrl } from '../contract/public.js';
import type { Check, Contract, DoneType } from '../contract/types.js';
import { ownerOf, ROLES, type Role } from './roles.js';

export interface DraftInput {
  siteId: string;
  issueKey: string;
  summary: string;
  description?: string;
  /** From Jira when a token is at hand: Epic, Initiative, Story… */
  issueType?: string;
  /** How many child work items it has, when known. */
  childCount?: number;
  /** The teammate drafting it; none for the generalist. */
  role?: Role;
}

/** What the site's sandbox has right now, read before drafting. */
export interface SandboxFacts {
  /** Tables in the app's database (public schema), lower case. */
  tables: string[];
  /** Routes the app serves. */
  routes: string[];
  /** Running Postgres major version, if the database answered. */
  pgMajor?: number;
  /** Whether the sandbox keeps backups that a restore check can test. */
  backups: boolean;
  /** Rows per table right now, for "no rows lost" baselines. */
  rowCounts?: Record<string, number>;
  /** Set when the facts come from the site's private-network runner: checks then run there. */
  via?: 'runner';
}

/** What is known about the work item itself. */
export interface WorkItemFacts {
  issueKey?: string;
  issueType?: string;
  childCount?: number;
}

export type Draft = Pick<Contract, 'outcome' | 'type' | 'checks' | 'intervalSec'> & {
  /** Plain-words reasons, one per check. */
  why: string[];
  /** Checks the work item asks for that another teammate owns. */
  handoff?: { role: Role; title: string }[];
};

export interface Drafter {
  draft(input: DraftInput, facts: SandboxFacts): Promise<Draft>;
}

/** Sandbox targets every template site has. See docs/SANDBOX.md. */
export const TARGETS = { db: 'db', app: 'app' } as const;

/** Wanting it fast without a number: a 500 ms starting point the person can change. */
const FAST = /\b(fast|slow|latency|response times?|snappy|quick(?:ly)?)\b/i;
const FAST_DEFAULT_MS = 500;

/** Words that mean an outcome is about the app answering, mapped to the route that shows it. */
const ROUTE_WORDS: [RegExp, string][] = [
  [/\b(health|healthy|uptime|available|availability|reachable|responding|outage)\b/i, '/health'],
  [/\b(api|app|service|site|server)\b[^.]*\b(answers?|respond|responds|is up|stays up|works?)\b/i, '/health'],
  [/\border\s*counts?\b|\bcount(?:ing)? (?:of )?orders\b/i, '/orders/count'],
  [FAST, '/health'],
];
/**
 * A clause that asks to leave something out: "don't check X", "no need to
 * verify X", "not the health endpoint", "skip backups". Plain negative
 * outcomes ("no orders are lost") are not negations of a check.
 */
const NEGATION = /\b(?:don'?t|do not|doesn'?t need to|no need to|never)\s+(?:\w+\s+){0,2}?(?:check|verify|test|monitor|watch|track|include|bother)\b|\b(?:skip|except|exclude|ignore|without)\b|\bnot\s+(?:the|that|this|any|table|endpoint|backups?)\b/i;
const BACKUP = /\b(backups?|restor(?:e|es|ed|ing|able)|pg_dump|dumps?)\b/i;
/** Words that mean rows must not be lost, so the check keeps today's count. */
const LOSS = /\b(los[et]|losing|loss|keep|every|never|no\s+\w+\s+(?:is|are|get)\s+lost|all\s+(?:the\s+)?(?:orders|rows|data))\b/i;
/** Words about the work under this one. */
const HIERARCHY = /\b(child(?:ren)?|sub-?tasks?|stor(?:y|ies)|epics?|(?:all|every)\s+(?:the\s+)?(?:work|items?|tasks?|stories|epics?|deliverables?))\b/i;
const BUGS = /\b(bugs?|defects?)\b/i;
/** Work item types whose done is their children's done. */
const PARENT_TYPES = /^(epic|initiative|campaign|feature|theme|program)$/i;

/** A web address in text. Only https ones become checks; see public.ts. */
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'`|]+/gi;

export const DEFAULT_INTERVAL_SEC = 60;

/** A probe from the catalogue, ready to become a check. */
export interface Probe { check: Check; why: string }

export const probes = {
  pgMajor(v: number): Probe {
    return {
      check: { id: 'pg-version', title: `Postgres runs version ${v}`, kind: 'sql', target: TARGETS.db,
        query: "select current_setting('server_version_num')::int / 10000", expect: { op: 'eq', value: v } },
      why: `The work item asks for Postgres ${v}, so the running server must report major version ${v}.`,
    };
  },
  tableRows(table: string, keepAtLeast?: number): Probe {
    // `table` is only ever a name read from the sandbox's own catalogue.
    if (keepAtLeast && keepAtLeast > 0) {
      return {
        check: { id: `rows-${table}`, title: `Table ${table} keeps at least its ${keepAtLeast} rows`, kind: 'sql', target: TARGETS.db,
          query: `select count(*) from public."${table}"`, expect: { op: 'gte', value: keepAtLeast } },
        why: `The work item says no ${table} may be lost, so ${table} must keep at least the ${keepAtLeast} rows it has now.`,
      };
    }
    return {
      check: { id: `rows-${table}`, title: `Table ${table} has rows`, kind: 'sql', target: TARGETS.db,
        query: `select count(*) from public."${table}"`, expect: { op: 'gte', value: 1 } },
      why: `The work item names table ${table}, so it must exist and not be empty.`,
    };
  },
  route(path: string, maxMs?: number): Probe {
    const check: Check = { id: `http${path.replace(/[^a-z0-9]+/gi, '-').replace(/-$/, '') || '-root'}`,
      title: `App answers ${path} with 200${maxMs ? ` within ${maxMs} ms` : ''}`, kind: 'http', target: TARGETS.app, path, expectStatus: 200 };
    if (maxMs) check.maxLatencyMs = maxMs;
    return { check, why: maxMs ? `The app must answer ${path} within ${maxMs} ms.` : `The app must answer ${path}.` };
  },
  url(url: string, maxMs?: number, opts: { status?: number; contains?: string } = {}): Probe {
    const u = new URL(url);
    const status = opts.status ?? 200;
    const slug = `${u.hostname}${u.pathname}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
    const want = `${status}${maxMs ? ` within ${maxMs} ms` : ''}${opts.contains ? ` and shows "${opts.contains}"` : ''}`;
    const check: Check = { id: `url-${slug}`, title: `${u.hostname}${u.pathname === '/' ? '' : u.pathname} answers ${want}`,
      kind: 'url', url, expectStatus: status };
    if (maxMs) check.maxLatencyMs = maxMs;
    if (opts.contains) check.bodyIncludes = opts.contains;
    // The address isn't followed by punctuation: Jira's linkifier would take it into the link.
    return { check, why: `The work item names the address ${url} and it must answer ${want}. It is checked from the internet, as a customer would reach it.` };
  },
  backupRestores(): Probe {
    return {
      check: { id: 'backup-restores', title: 'Latest backup restores into a scratch database', kind: 'exec', target: TARGETS.db,
        cmd: ['/sandbox/bin/verify-restore'], stdout: { op: 'gte', value: 1 }, timeoutMs: 60_000 },
      why: 'A backup only counts if it restores, so the latest dump is restored into a scratch database and its rows are counted.',
    };
  },
  childrenDone(issueKey: string): Probe {
    return {
      check: { id: 'jira-children-done', title: `Every child of ${issueKey} is done and still holds`, kind: 'jira', probe: 'children-done', issueKey },
      why: `${issueKey} is done when the work under it is: every child work item is done, and a child with its own Still Done contract still holds. If one reopens or breaks, ${issueKey} reopens too.`,
    };
  },
  noOpenLinkedBugs(issueKey: string): Probe {
    return {
      check: { id: 'jira-no-open-bugs', title: `No open bugs are linked to ${issueKey}`, kind: 'jira', probe: 'no-open-linked-bugs', issueKey },
      why: 'The work item mentions bugs, so none linked to it may still be open.',
    };
  },
  signOff(days = 30): Probe {
    return {
      check: { id: 'sign-off', title: 'A person confirms the outcome', kind: 'attestation', validForDays: days },
      why: `Nothing here can be checked automatically, so a person signs off, and the sign-off expires after ${days} days.`,
    };
  },
};

/** What the text asks for, split into what to check and what to leave out. */
export interface Mentions {
  wanted: Probe[];
  unwanted: string[];
  /** Web addresses that won't be checked, with the reason. */
  refused?: string[];
}

/**
 * Reads the probes a piece of text mentions, using only what the sandbox has.
 * A mention in a negated clause ("don't check the health endpoint") lands in
 * `unwanted` instead.
 */
export function mentions(input: string, facts: SandboxFacts, item: WorkItemFacts = {}): Mentions {
  const wanted: Probe[] = [];
  const unwanted: string[] = [];
  let text = input;
  // Web addresses first: their dots would otherwise split clauses. Each
  // becomes a placeholder, so "https://x/health" doesn't also name /health.
  const urls: string[] = [];
  const refused: string[] = [];
  text = text.replace(URL_IN_TEXT, (m) => {
    const raw = m.replace(/[.,;:!?)\]'"]+$/, '');
    const ok = publicUrl(raw);
    if ('refused' in ok) { refused.push(`${raw}: ${ok.refused}`); return ' '; }
    if (!urls.includes(ok.url)) urls.push(ok.url);
    return ` webaddress${urls.indexOf(ok.url)} `;
  });
  for (const clause of text.split(/[.;\n]|,\s*(?:but|and)\b|\bbut\b/i)) {
    const negated = NEGATION.test(clause);
    // Each clause's own time budget: "/health within 300 ms. The storefront within 1500 ms" are two budgets.
    const ms = /(\d{2,5})\s*ms\b/i.exec(clause);
    const maxMs = ms ? Number(ms[1]) : undefined;
    const found: Probe[] = [];
    const v = postgresTarget(clause);
    if (v !== undefined) found.push(probes.pgMajor(v));
    if (item.issueKey && HIERARCHY.test(clause)) found.push(probes.childrenDone(item.issueKey));
    if (item.issueKey && BUGS.test(clause)) found.push(probes.noOpenLinkedBugs(item.issueKey));
    for (const t of facts.tables) {
      if (tableWord(t).test(clause)) found.push(probes.tableRows(t, LOSS.test(clause) ? facts.rowCounts?.[t] : undefined));
    }
    for (const r of facts.routes) if (r !== '/' && clause.includes(r)) found.push(probes.route(r, maxMs));
    // A clause that names a web address is about that address, not the sandbox app.
    for (const [re, route] of /\bwebaddress\d+\b/.test(clause) ? [] : ROUTE_WORDS) {
      if (re.test(clause) && facts.routes.includes(route)) found.push(probes.route(route, maxMs ?? (re === FAST ? FAST_DEFAULT_MS : undefined)));
    }
    if (facts.backups && BACKUP.test(clause)) found.push(probes.backupRestores());
    for (const [i, u] of urls.entries()) {
      if (!new RegExp(`\\bwebaddress${i}\\b`).test(clause)) continue;
      const contains = /\b(?:contains?|shows?|includes?|says)\s+["“]([^"”\n]{1,80})["”]/i.exec(clause)?.[1];
      const st = /\b(?:answers?|returns?|responds?(?: with)?)\s+(?:with\s+)?([1-5]\d\d)\b/i.exec(clause);
      found.push(probes.url(u, maxMs ?? (FAST.test(clause) ? FAST_DEFAULT_MS : undefined), {
        ...(st ? { status: Number(st[1]) } : {}), ...(contains ? { contains } : {}),
      }));
    }
    for (const p of found) {
      if (negated) unwanted.push(p.check.id);
      else if (!wanted.some((w) => w.check.id === p.check.id)) wanted.push(p);
    }
  }
  // An Epic, an Initiative or anything with children is done when its children are.
  const parent = item.issueKey && ((item.childCount ?? 0) > 0 || PARENT_TYPES.test(item.issueType ?? ''));
  if (parent && !wanted.some((w) => w.check.id === 'jira-children-done') && !unwanted.includes('jira-children-done')) {
    wanted.unshift(probes.childrenDone(item.issueKey!));
  }
  // Same check from several clauses (e.g. two latencies): the first one wins.
  return { wanted: wanted.filter((p) => !unwanted.includes(p.check.id)), unwanted, ...(refused.length ? { refused } : {}) };
}

/**
 * How a text names a table: its name, or for a plural name the singular too
 * ("keep every order" names table orders), but not the idioms "in order to"
 * or "order of", and not "order count", which names the /orders/count route
 * (so "don't bother with the order count endpoint" doesn't drop the table). Table names are plain identifiers read from the catalogue.
 */
function tableWord(t: string): RegExp {
  const singular = /^[a-z_][a-z0-9_]*[a-z]s$/.test(t) && t.length > 3 ? t.slice(0, -1) : '';
  return singular
    ? new RegExp(`\\b${t}\\b(?!\\s+counts?\\b)|(?<!\\bin\\s)\\b${singular}\\b(?!\\s+(?:to|of|counts?)\\b)`, 'i')
    : new RegExp(`\\b${t}\\b`, 'i');
}

export class CatalogueDrafter implements Drafter {
  async draft(input: DraftInput, facts: SandboxFacts): Promise<Draft> {
    const text = [input.summary, input.description ?? ''].join('\n');
    const { wanted } = mentions(text, facts, { issueKey: input.issueKey, ...(input.issueType ? { issueType: input.issueType } : {}), ...(input.childCount !== undefined ? { childCount: input.childCount } : {}) });
    const outcome = input.summary.trim() || input.issueKey;
    if (!input.role) return build(outcome, wanted);
    const { own, handoff } = split(input.role, wanted);
    return { ...build(outcome, own, ROLES[input.role].intervalSec), ...(handoff.length ? { handoff } : {}) };
  }
}

/** A specialist's share of the probes, and the rest named with the teammate who owns each. */
export function split(role: Role, ps: Probe[]): { own: Probe[]; handoff: { role: Role; title: string }[] } {
  const own = ps.filter((p) => ROLES[role].owns(p.check));
  const handoff = ps.filter((p) => !ROLES[role].owns(p.check))
    .map((p) => ({ role: ownerOf(p.check) ?? role, title: p.check.title }))
    .filter((h) => h.role !== role);
  return { own, handoff };
}

/** A draft from a list of probes; none means "ask", which the agent handles. */
export function build(outcome: string, ps: Probe[], intervalSec = DEFAULT_INTERVAL_SEC): Draft {
  const type: DoneType = ps.length && ps.every((p) => p.check.kind === 'attestation') ? 'attested' : 'verified';
  return {
    outcome, type, checks: ps.map((p) => p.check), why: ps.map((p) => p.why),
    intervalSec: type === 'attested' ? Math.max(intervalSec, 3600) : intervalSec,
  };
}

/** What can be checked in this sandbox, in words, for when the agent has to ask. */
export function menu(facts: SandboxFacts): string[] {
  const lines = [
    `- the Postgres version (it runs ${facts.pgMajor ?? 'an unknown version'} now), e.g. "upgrade Postgres to 16"`,
    ...facts.tables.map((t) => `- table ${t} has rows, e.g. "no orders are lost"`).slice(0, 5),
    ...facts.routes.filter((r) => r !== '/').map((r) => `- the app answers ${r}, optionally within a time, e.g. "${r} within 300 ms"`),
  ];
  if (facts.backups) lines.push('- the latest backup restores, e.g. "backups restore"');
  lines.push('- a public https address answers, e.g. "https://shop.example.com/health within 300 ms"');
  lines.push('- or a person signs off: reply "sign off"');
  return lines;
}

/**
 * The Postgres major version a text asks for, in the ways people write it:
 * "Upgrade Postgres to 16", "Update postgres to v16", "PostgreSQL 14 -> 16",
 * "move the db to pg16", "Postgres version 16". Majors 10 to 30 only.
 */
export function postgresTarget(text: string): number | undefined {
  const names = String.raw`(?:postgre(?:s|sql)|pg)`;
  const ver = String.raw`v?(?:ersion\s*)?(\d{2})(?:\.\d+)*\b`;
  const patterns = [
    new RegExp(String.raw`\b${names}\b[^\n]{0,40}?(?:\bto\b|→|->)\s*(?:${names}\s*)?${ver}`, 'i'),
    new RegExp(String.raw`\b${names}\s*${ver}`, 'i'),
    new RegExp(String.raw`\b(?:upgrade|update|move|migrate)\b[^\n]{0,40}?\b(?:database|db)\b[^\n]{0,20}?\bto\s*(?:${names}\s*)?${ver}`, 'i'),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    const v = m ? Number(m[1]) : NaN;
    if (v >= 10 && v <= 30) return v;
  }
  return undefined;
}

/** The draft in plain words, as shown to the person in Jira. */
export function renderDraft(issueKey: string, d: Draft, notes: string[] = []): string {
  const passOn = handoffLines(d.handoff);
  const kind = { verified: 'Verified (checked automatically)', measured: 'Measured (threshold over time)', attested: 'Attested (a person signs off)' }[d.type];
  const every = d.intervalSec >= 3600 ? `${d.intervalSec / 3600} h` : d.intervalSec >= 60 ? `${d.intervalSec / 60} min` : `${d.intervalSec} s`;
  return [
    ...notes, ...(notes.length ? [''] : []),
    `Here is what "done" will mean for ${issueKey}:`,
    '',
    `Outcome: ${d.outcome}`,
    `Type of done: ${kind}`,
    '',
    ...d.checks.map((c, i) => `${i + 1}. ${c.title}. ${d.why[i] ?? ''}`.trim()),
    '',
    `I'll re-check every ${every} after Done, and reopen ${issueKey} with evidence if it stops being true.`,
    ...passOn,
    'Reply "approve" to start. To change it: "remove 2", "every 5 min", or say what else to check.',
  ].join('\n');
}

/** Tells the person which teammate to add for the checks this agent doesn't own. */
export function handoffLines(h: Draft['handoff']): string[] {
  if (!h?.length) return [];
  const by = new Map<Role, string[]>();
  for (const x of h) by.set(x.role, [...(by.get(x.role) ?? []), x.title]);
  return ['', ...[...by].map(([r, titles]) => `Not mine to watch: ${titles.map((t) => `"${t}"`).join(', ')}. That's ${ROLES[r].name}'s job; assign a sub-task to it.`)];
}
