// The project page: every outcome Still Done watches in one project, and a
// one-click sample release tree so a judge doesn't have to type tickets.
// Reads and writes Jira as the person looking at the page.
import { when } from './agent/agent.js';
import { agentName } from './agent/roles.js';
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

/**
 * Creates a small release tree to try Still Done on: an Epic and three tasks,
 * each written so a different teammate owns it. Clicking again returns the
 * same tree instead of making another.
 */
export async function seedSample(projectKey: string, jira: ProjectJira) {
  if (!PROJECT_KEY.test(projectKey) || !(await jira.projectVisible(projectKey))) throw new ProjectNotVisible('You can’t see this project.');
  const existing = await jira.labelled(projectKey, SAMPLE_LABEL);
  if (existing.length) return { created: false, keys: existing.map((i) => i.key), next: nextSteps(existing.map((i) => i.key)) };
  const types = await jira.issueTypes(projectKey);
  const byName = (n: RegExp) => types.find((t) => !t.subtask && n.test(t.name));
  const epic = byName(/^epic$/i) ?? types.find((t) => t.level === 1);
  const task = byName(/^task$/i) ?? byName(/^story$/i) ?? types.find((t) => !t.subtask && (t.level ?? 0) === 0);
  if (!task) throw new Error('This project has no Task or Story type to create work items with.');
  const labels = [SAMPLE_LABEL];
  const parentKey = epic
    ? await jira.createIssue({ projectKey, typeId: epic.id, summary: 'Shop ready for the winter sale', description: 'The shop is ready when every piece of work under this Epic is done and stays done.', labels })
    : undefined;
  const tasks = [
    { summary: 'Upgrade the shop database to Postgres 16', description: 'Upgrade Postgres to 16.\nThe API health endpoint answers within 300 ms.\nNightly backups must restore.' },
    { summary: 'No orders lost in the migration', description: 'Keep every order through the upgrade and the sale.' },
    { summary: 'Storefront stays fast for the sale', description: 'The storefront https://www.atlassian.com/ answers within 1500 ms.' },
  ];
  const keys: string[] = parentKey ? [parentKey] : [];
  for (const t of tasks) keys.push(await jira.createIssue({ projectKey, typeId: task.id, ...t, labels, ...(parentKey ? { parentKey } : {}) }));
  return { created: true, keys, next: nextSteps(keys) };
}

function nextSteps(keys: string[]): string[] {
  const [epic, db, orders, web] = keys.length === 4 ? keys : [undefined, ...keys];
  return [
    db && `Assign ${db} to Still Done · SRE, open the agent chat and reply "approve".`,
    orders && `Assign ${orders} to Still Done · QA and approve.`,
    web && `Assign ${web} to Still Done · SRE and approve (it checks the live site).`,
    epic && `Assign ${epic} to Still Done · PM: it stays Done only while every task under it does.`,
    'Then break something from the Practice sandbox in any task’s Still Done panel and watch the tickets reopen.',
  ].filter((x): x is string => !!x);
}
