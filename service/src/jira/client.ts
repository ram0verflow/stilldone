// Minimal Jira REST client for the writes Still Done makes: comments and
// transitions. Uses the app system token so changes show as the app.
import { adfText } from '../rovo/actions.js';
import type { Outbox, OutboxItem } from './outbox.js';

export interface JiraClientOptions {
  cloudId: string;
  token: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

interface Transition { id: string; name: string; to: { name: string; statusCategory?: { key: string } } }

/** Transitions into a done status that don't mean "done": never used to close. */
const NOT_REALLY_DONE = /won'?t|cancel|reject|declin|duplicate|invalid|abandon|obsolete/i;
const DONE_NAME = /\b(done|resolve|close|complete|finish)/i;

export class JiraClient {
  private base: string;
  private f: typeof fetch;
  constructor(private o: JiraClientOptions) {
    this.base = o.apiBase ?? `https://api.atlassian.com/ex/jira/${encodeURIComponent(o.cloudId)}`;
    this.f = o.fetchFn ?? fetch;
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = {
      method,
      // Names come back in the app user's locale otherwise (the live site
      // answered '待办' and '已完成' for To Do and Done).
      headers: { authorization: `Bearer ${this.o.token}`, accept: 'application/json', 'accept-language': 'en-US', 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await this.f(`${this.base}${path}`, init);
    if (!res.ok) throw new Error(`Jira ${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.status === 204 ? undefined : res.json().catch(() => undefined);
  }

  addComment(issueKey: string, text: string): Promise<unknown> {
    return this.call('POST', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`, { body: adf(text) });
  }

  /**
   * The work item as this token's user sees it (use a user token for that),
   * or undefined when it doesn't exist or the user can't see it.
   */
  async issue(issueKey: string): Promise<{ id: string; key: string; summary: string; description: string; type: string } | undefined> {
    let r: { id?: string; key?: string; fields?: { summary?: string; description?: unknown; issuetype?: { name?: string } } } | undefined;
    try {
      r = (await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,description,issuetype`)) as typeof r;
    } catch (e) {
      if (/HTTP (401|403|404)\b/.test((e as Error).message)) return undefined;
      throw e;
    }
    if (!r?.key) return undefined;
    return { id: r.id ?? '', key: r.key, summary: r.fields?.summary ?? '', description: adfText(r.fields?.description).trim(), type: r.fields?.issuetype?.name ?? '' };
  }

  /** A work item's children (Epic → stories, Initiative → epics), with whether each is done. */
  async children(issueKey: string): Promise<{ key: string; status: string; done: boolean }[]> {
    return this.search(`parent = ${safeKey(issueKey)} ORDER BY key`);
  }

  /** Bugs linked to a work item that aren't done. */
  async openLinkedBugs(issueKey: string): Promise<{ key: string; status: string }[]> {
    return this.search(`issue in linkedIssues("${safeKey(issueKey)}") AND issuetype = Bug AND statusCategory != Done ORDER BY key`);
  }

  private async search(jql: string): Promise<{ key: string; status: string; done: boolean }[]> {
    const r = (await this.call('POST', '/rest/api/3/search/jql', { jql, fields: ['status'], maxResults: 100 })) as
      { issues?: { key: string; fields?: { status?: { name?: string; statusCategory?: { key?: string } } } }[] } | undefined;
    return (r?.issues ?? []).map((i) => ({ key: i.key, status: i.fields?.status?.name ?? 'unknown', done: i.fields?.status?.statusCategory?.key === 'done' }));
  }

  /** Whether this token's user can see a project. */
  async projectVisible(projectKey: string): Promise<boolean> {
    if (!PROJECT_KEY.test(projectKey)) return false;
    try { await this.call('GET', `/rest/api/3/project/${encodeURIComponent(projectKey)}`); return true; } catch (e) {
      if (/HTTP (401|403|404)\b/.test((e as Error).message)) return false;
      throw e;
    }
  }

  /** Work types a project can create, by name. */
  async issueTypes(projectKey: string): Promise<{ id: string; name: string; subtask: boolean; level?: number }[]> {
    const r = (await this.call('GET', `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?maxResults=50`)) as
      { issueTypes?: { id: string; name: string; subtask?: boolean; hierarchyLevel?: number }[]; values?: { id: string; name: string; subtask?: boolean; hierarchyLevel?: number }[] } | undefined;
    return (r?.issueTypes ?? r?.values ?? []).map((t) => ({ id: t.id, name: t.name, subtask: !!t.subtask, ...(t.hierarchyLevel !== undefined ? { level: t.hierarchyLevel } : {}) }));
  }

  /** Work items in a project that carry a label, oldest first. */
  async labelled(projectKey: string, label: string): Promise<{ key: string; status: string; done: boolean }[]> {
    if (!PROJECT_KEY.test(projectKey) || !/^[a-z0-9-]+$/.test(label)) throw new Error('refused project key or label');
    return this.search(`project = "${projectKey}" AND labels = "${label}" ORDER BY created ASC`);
  }

  /** Creates a work item; returns its key. */
  async createIssue(f: { projectKey: string; typeId: string; summary: string; description: string; parentKey?: string; labels?: string[] }): Promise<string> {
    const r = (await this.call('POST', '/rest/api/3/issue', { fields: {
      project: { key: f.projectKey }, issuetype: { id: f.typeId }, summary: f.summary, description: adf(f.description),
      ...(f.parentKey ? { parent: { key: f.parentKey } } : {}), ...(f.labels ? { labels: f.labels } : {}),
    } })) as { key?: string } | undefined;
    if (!r?.key) throw new Error('Jira created no work item');
    return r.key;
  }

  /** Which of these work items this token's user can see. */
  async visible(issueKeys: string[]): Promise<Set<string>> {
    const seen = await Promise.all(issueKeys.slice(0, 50).map(async (k) => ((await this.issue(k)) ? k : undefined)));
    return new Set(seen.filter((k): k is string => !!k));
  }

  /** The work item's status name and category key (new, indeterminate, done). */
  async status(issueKey: string): Promise<{ name: string; category: string }> {
    const r = (await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status`)) as
      { fields?: { status?: { name?: string; statusCategory?: { key?: string } } } } | undefined;
    const s = r?.fields?.status;
    return { name: s?.name ?? 'unknown', category: s?.statusCategory?.key ?? 'unknown' };
  }

  /**
   * Records on the work item whether its outcome holds, as the entity property
   * the Still Done workflow validator reads. A validator on a Done transition
   * then refuses Done while a check is failing. Never throws: a work item with a
   * stale or missing property is only less protected, and if the validator
   * refuses one of our own closes because of it, the outbox retries.
   */
  async markOutcome(issueKey: string, holds: boolean): Promise<boolean> {
    try {
      await this.call('PUT', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${OUTCOME_PROPERTY}`, { holds, at: new Date().toISOString() });
      return true;
    } catch (e) {
      console.error(`could not mark ${issueKey} holds=${holds}: ${(e as Error).message}`);
      return false;
    }
  }

  /** Removes the mark, for a work item Still Done no longer watches. Never throws. */
  async clearOutcome(issueKey: string): Promise<boolean> {
    try {
      await this.call('DELETE', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/properties/${OUTCOME_PROPERTY}`);
      return true;
    } catch (e) {
      if (/HTTP 404\b/.test((e as Error).message)) return true;
      console.error(`could not clear the mark on ${issueKey}: ${(e as Error).message}`);
      return false;
    }
  }

  private async transitions(issueKey: string): Promise<Transition[]> {
    const r = (await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`)) as { transitions?: Transition[] };
    return r?.transitions ?? [];
  }

  private async doTransition(issueKey: string, t: Transition): Promise<void> {
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`, { transition: { id: t.id } });
  }

  /**
   * Moves a done work item back to work. A work item that isn't done is left
   * alone. Returns what happened, in words for the comment.
   */
  async reopen(issueKey: string): Promise<string> {
    const s = await this.status(issueKey);
    if (s.category !== 'done') return `${issueKey} is already ${s.name}, so I left its status alone.`;
    const ts = await this.transitions(issueKey);
    const pick = ts.find((t) => /reopen/i.test(t.name))
      ?? ts.find((t) => t.to.statusCategory?.key === 'indeterminate')
      ?? ts.find((t) => t.to.statusCategory?.key === 'new');
    if (!pick) return `I couldn't move ${issueKey} out of ${s.name}: its workflow has no transition back to work.`;
    await this.doTransition(issueKey, pick);
    return `Moved ${issueKey} from ${s.name} to ${pick.to.name}.`;
  }

  /**
   * Moves a work item to a real done status ("Done", "Resolved"), never to
   * "Won't Do" or "Cancelled". A work item that is already done is left alone.
   */
  async close(issueKey: string): Promise<string> {
    const s = await this.status(issueKey);
    if (s.category === 'done') return `${issueKey} is already ${s.name}.`;
    const ts = (await this.transitions(issueKey)).filter((t) => t.to.statusCategory?.key === 'done'
      && !NOT_REALLY_DONE.test(t.name) && !NOT_REALLY_DONE.test(t.to.name));
    const pick = ts.find((t) => DONE_NAME.test(t.name) || DONE_NAME.test(t.to.name)) ?? ts[0];
    if (!pick) return `I couldn't move ${issueKey} to done: its workflow has no transition there from ${s.name}.`;
    await this.doTransition(issueKey, pick);
    return `Moved ${issueKey} from ${s.name} to ${pick.to.name}.`;
  }
}

/** The issue property the workflow validator in forge/manifest.yml reads. Keep the two in step. */
export const OUTCOME_PROPERTY = 'still-done-outcome';

/** Only a work item key ever goes into JQL. */
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,9}$/;

function safeKey(k: string): string {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(k)) throw new Error(`refused work item key ${JSON.stringify(k.slice(0, 40))}`);
  return k;
}

/**
 * Plain text to Atlassian Document Format: one paragraph per line, and runs
 * of "- " lines as a bullet list. Blank lines are dropped, since Jira already
 * spaces paragraphs (empty paragraphs showed as large gaps).
 */
export function adf(text: string): unknown {
  const content: unknown[] = [];
  let list: unknown[] | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith('- ')) {
      if (!list) { list = []; content.push({ type: 'bulletList', content: list }); }
      list.push({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: line.slice(2) }] }] });
      continue;
    }
    list = undefined;
    if (line.trim()) content.push({ type: 'paragraph', content: [{ type: 'text', text: line }] });
  }
  return { type: 'doc', version: 1, content };
}

/**
 * Sends one claimed item: mark whether the outcome holds, move the work item
 * (once), then comment with what happened. A 'mark' item only sets the mark
 * to "doesn't hold", or removes it when its text is 'clear'.
 */
async function send(outbox: Outbox, item: OutboxItem, jira: JiraClient): Promise<void> {
  if (item.kind === 'mark') {
    if (item.text === 'clear') await jira.clearOutcome(item.issueKey);
    else await jira.markOutcome(item.issueKey, false);
    outbox.done(item.id);
    return;
  }
  // Mark before moving: a close must pass the validator, and a reopened work
  // item must not be moved back to Done by hand while the outcome is broken.
  if (item.moved === undefined && item.kind !== 'comment') await jira.markOutcome(item.issueKey, item.kind === 'close');
  let moved = item.moved;
  if (moved === undefined && item.kind !== 'comment') {
    moved = item.kind === 'reopen' ? await jira.reopen(item.issueKey) : await jira.close(item.issueKey);
    outbox.moved(item.id, moved);
  }
  await jira.addComment(item.issueKey, moved ? `${item.text}\n\n${moved}` : item.text);
  outbox.done(item.id);
}

/** Sends what is ready for a site. Returns how many went out and failed. */
export async function drainOutbox(outbox: Outbox, siteId: string, jira: JiraClient, limit = 10, rounds = 5): Promise<{ sent: number; failed: number }> {
  let sent = 0; let failed = 0;
  // Different work items in parallel; each work item's own items stay in
  // order, one per round, so a work item's queued changes take a few rounds.
  for (let round = 0; round < rounds; round++) {
    const items = outbox.claim(siteId, limit);
    if (!items.length) break;
    let roundSent = 0;
    await Promise.all(items.map(async (item) => {
      try {
        await send(outbox, item, jira);
        sent++; roundSent++;
      } catch (err) {
        outbox.failed(item.id, err instanceof Error ? err.message : String(err));
        failed++;
      }
    }));
    if (!roundSent) break;
  }
  return { sent, failed };
}
