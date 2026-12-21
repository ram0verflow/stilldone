// The project page: every outcome Still Done watches in one project, and a
// one-click sample release tree so a judge doesn't have to type tickets.
// Reads and writes Jira as the person looking at the page.
import { when } from './agent/agent.js';
import { agentName, type Role } from './agent/roles.js';
import type { ContractStore } from './contract/store.js';
import { PROJECT_KEY } from './jira/client.js';

export interface ProjectJira {
  projectVisible(projectKey: string): Promise<boolean>;
  visible(issueKeys: string[]): Promise<Set<string>>;
  issueTypes(projectKey: string): Promise<{ id: string; name: string; subtask: boolean; level?: number }[]>;
  labelled(projectKey: string, label: string): Promise<{ key: string; status: string; done: boolean }[]>;
  createIssue(f: { projectKey: string; typeId: string; summary: string; description: string; parentKey?: string; labels?: string[] }): Promise<string>;
}

export const SAMPLE_LABEL = 'still-done-sample';

const STATE: Record<string, string> = {
  holding: 'holds', broken: 'broken', suspect: 'checking again', repairing: 'being repaired', not_yet: 'not true yet', unverified: 'not checked yet',
};

export class ProjectNotVisible extends Error {}

/** Watched outcomes in a project, broken first, only work items this person can see. */
export async function overview(contracts: ContractStore, siteId: string, projectKey: string, jira: ProjectJira) {
  if (!PROJECT_KEY.test(projectKey) || !(await jira.projectVisible(projectKey))) throw new ProjectNotVisible('You can’t see this project.');
  const mine = contracts.bySite(siteId).filter((c) => contracts.isActive(c.id) && c.issueKey.startsWith(`${projectKey}-`));
  const visible = await jira.visible([...new Set(mine.map((c) => c.issueKey))]);
  const order: Record<string, number> = { broken: 0, suspect: 1, repairing: 2, not_yet: 3, unverified: 4, holding: 5 };
  const rows = mine.filter((c) => visible.has(c.issueKey)).map((c) => {
    const s = contracts.status(c.id);
    const v = contracts.history(c.id, 1)[0];
    const failing = c.checks.filter((x) => s?.failing.includes(x.id)).map((x) => {
      const e = v?.evidence.find((y) => y.checkId === x.id);
      return `${x.title}${e ? `: saw ${e.observed}` : ''}`;
    });
    return {
      issueKey: c.issueKey, outcome: c.outcome, watchedBy: agentName(c.role), state: s?.state ?? 'unverified',
      stateText: STATE[s?.state ?? 'unverified'] ?? s?.state, checks: c.checks.length,
      lastChecked: s?.lastCheckedAt ?? null, ...(s?.brokeAt ? { brokeAt: when(s.brokeAt) } : {}), failing,
      rollup: c.checks.some((x) => x.kind === 'jira' && x.probe === 'children-done'),
    };
  }).sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.issueKey.localeCompare(b.issueKey, 'en', { numeric: true }));
  const count = (st: string) => rows.filter((r) => r.state === st).length;
  return { projectKey, rows, summary: { watched: rows.length, holding: count('holding'), broken: count('broken') + count('suspect'), notYet: count('not_yet') + count('unverified') } };
}

/** One sample work item and the teammate whose checks it gets. */
export interface SampleItem {
  issueKey: string;
  summary: string;
  description: string;
  role: Role;
  issueType?: string;
  childCount?: number;
}

export interface SeedOptions {
  /**
   * Sets up each item's outcome contract the way its agent would draft it,
   * already approved, so the tree can be broken and fixed at once. Items come
   * children first and the Epic last.
   */
  watch?: (items: SampleItem[]) => Promise<unknown>;
  /** Whether a work item has an active contract, for a second click. */
  isWatched?: (issueKey: string) => boolean;
  /** How long to wait for `watch` before answering; the rest finishes in the background. */
  waitMs?: number;
}

const TASKS: { summary: string; description: string; role: Role }[] = [
  { summary: 'Upgrade the shop database to Postgres 16', description: 'Upgrade Postgres to 16.\nThe API health endpoint answers within 300 ms.\nNightly backups must restore.', role: 'sre' },
  { summary: 'No orders lost in the migration', description: 'Keep every order through the upgrade and the sale.', role: 'qa' },
  { summary: 'Storefront stays fast for the sale', description: 'The storefront https://www.atlassian.com/ answers within 1500 ms.', role: 'sre' },
];
const EPIC = { summary: 'Shop ready for the winter sale', description: 'The shop is ready when every piece of work under this Epic is done and stays done.', role: 'pm' as Role };

/**
 * Creates a small release tree to try Still Done on: an Epic and three tasks,
 * each written so a different teammate owns it. With `watch`, it also sets up
 * the checks each teammate would draft, marked as the sample's, so a judge can
 * break things straight away. Clicking again returns the same tree instead of
 * making another.
 */
export async function seedSample(projectKey: string, jira: ProjectJira, o: SeedOptions = {}) {
  if (!PROJECT_KEY.test(projectKey) || !(await jira.projectVisible(projectKey))) throw new ProjectNotVisible('You can’t see this project.');
  const existing = await jira.labelled(projectKey, SAMPLE_LABEL);
  if (existing.length) {
    const keys = existing.map((i) => i.key);
    const watching = !!o.isWatched && keys.every((k) => o.isWatched!(k));
    return { created: false, keys, watching, next: nextSteps(keys, watching) };
  }
  const types = await jira.issueTypes(projectKey);
  const byName = (n: RegExp) => types.find((t) => !t.subtask && n.test(t.name));
  const epic = byName(/^epic$/i) ?? types.find((t) => t.level === 1);
  const task = byName(/^task$/i) ?? byName(/^story$/i) ?? types.find((t) => !t.subtask && (t.level ?? 0) === 0);
  if (!task) throw new Error('This project has no Task or Story type to create work items with.');
  const labels = [SAMPLE_LABEL];
  const parentKey = epic
    ? await jira.createIssue({ projectKey, typeId: epic.id, summary: EPIC.summary, description: EPIC.description, labels })
    : undefined;
  const items: SampleItem[] = [];
  for (const t of TASKS) {
    const key = await jira.createIssue({ projectKey, typeId: task.id, summary: t.summary, description: t.description, labels, ...(parentKey ? { parentKey } : {}) });
    items.push({ issueKey: key, ...t });
  }
  if (parentKey && epic) items.push({ issueKey: parentKey, ...EPIC, issueType: epic.name, childCount: TASKS.length });
  const keys = parentKey ? [parentKey, ...items.slice(0, -1).map((i) => i.issueKey)] : items.map((i) => i.issueKey);
  if (!o.watch) return { created: true, keys, watching: false, next: nextSteps(keys, false) };
  const started = o.watch(items).catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([started, new Promise((ok) => { timer = setTimeout(ok, o.waitMs ?? 15_000); })]);
  clearTimeout(timer);
  return { created: true, keys, watching: true, next: nextSteps(keys, true) };
}

function nextSteps(keys: string[], watching: boolean): string[] {
  const [epic, db, orders, web] = keys.length === 4 ? keys : [undefined, ...keys];
  if (watching) {
    return [
      `Each item already has the checks its agent would draft, approved by the sample. ${[orders, web].filter(Boolean).join(' and ')} hold, so they are Done.`,
      db && `${db} is not true yet: open its Still Done panel, show the Practice sandbox and run "Upgrade the database to Postgres 16" (about a minute).${epic ? ` Then ${epic} closes too.` : ''}`,
      orders && `Break it: run "Delete the 100 newest orders" and watch ${orders}${epic ? ` and ${epic}` : ''} reopen. "Restore missing orders from the latest backup" closes them again.`,
      web && `To see an agent draft its own checks, assign ${web} to Still Done · SRE, open its chat and reply "approve". That replaces the sample's checks.`,
    ].filter((x): x is string => !!x);
  }
  return [
    db && `Assign ${db} to Still Done · SRE, open the agent chat and reply "approve".`,
    orders && `Assign ${orders} to Still Done · QA and approve.`,
    web && `Assign ${web} to Still Done · SRE and approve (it checks the live site).`,
    epic && `Assign ${epic} to Still Done · PM: it stays Done only while every task under it does.`,
    'Then break something from the Practice sandbox in any task’s Still Done panel and watch the tickets reopen.',
  ].filter((x): x is string => !!x);
}

/** The quick test on the project page, step by step, read from the sample tree's own history. */
export interface QuickTest {
  keys: { epic?: string; db?: string; orders?: string; web?: string };
  /** Each step is done once the history shows it happened, so a reload doesn't forget. */
  steps: { created: boolean; madeTrue: boolean; epicClosed: boolean; broke: boolean; fixed: boolean; agentDrafted: boolean };
  /** The state of each sample item's active contract. */
  states: Record<string, string>;
}

/**
 * Where a judge is in the quick test: which sample items exist in this
 * project and which steps the evidence shows. Only the sample tree's
 * contracts count, so other work in the project can't tick a step.
 */
export function quickTest(contracts: ContractStore, siteId: string, projectKey: string): QuickTest {
  const all = contracts.everBySite(siteId).filter((x) => x.contract.issueKey.startsWith(`${projectKey}-`));
  const sample = all.filter((x) => x.contract.sample);
  const has = (pred: (id: string) => boolean) => sample.filter((x) => x.contract.checks.some((c) => pred(c.id)));
  // The newest sample tree wins if a project has had more than one.
  const keyOf = (xs: typeof sample) => xs.at(-1)?.contract.issueKey;
  const keys = {
    epic: keyOf(has((id) => id === 'jira-children-done')),
    db: keyOf(has((id) => id === 'pg-version')),
    orders: keyOf(has((id) => id.startsWith('rows-'))),
    web: keyOf(has((id) => id.startsWith('url-'))),
  };
  const on = (key?: string) => (key ? all.filter((x) => x.contract.issueKey === key) : []);
  /** Oldest first: held, failed, or unknown stretches across every contract the item had. */
  const runs = (key?: string) => on(key).flatMap((x) => contracts.history(x.contract.id, 200).map((h) => ({
    at: h.firstAt ?? h.at, state: h.inconclusive ? 'unknown' : h.holds ? 'held' : 'failed',
  }))).sort((a, b) => a.at.localeCompare(b.at));
  const held = (key?: string) => runs(key).some((r) => r.state === 'held');
  const orders = runs(keys.orders);
  const firstHeld = orders.findIndex((r) => r.state === 'held');
  const brokeAt = firstHeld < 0 ? -1 : orders.findIndex((r, i) => i > firstHeld && r.state === 'failed');
  const fixed = brokeAt >= 0 && orders.some((r, i) => i > brokeAt && r.state === 'held');
  const states: Record<string, string> = {};
  for (const k of Object.values(keys)) {
    const active = on(k).find((x) => x.active);
    if (k && active) states[k] = contracts.status(active.contract.id)?.state ?? 'unverified';
  }
  const web = on(keys.web);
  return {
    keys,
    steps: {
      created: sample.length > 0,
      madeTrue: held(keys.db),
      epicClosed: held(keys.epic),
      broke: brokeAt >= 0,
      fixed,
      agentDrafted: web.some((x) => x.active && !x.contract.sample && x.contract.role === 'sre'),
    },
    states,
  };
}
