// Minimal Jira REST client for what Still Done does in Jira: comments and
// transitions, and reading a work item's place in the hierarchy for
// roll-ups. Uses the app system token so changes show as the app.
import type { Outbox, OutboxItem } from './outbox.js';

export interface JiraClientOptions {
  cloudId: string;
  token: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

/** Jira answered with an error status. */
export class JiraError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** An issue key as Jira writes it; the only thing ever put into JQL. */
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
/** A roll-up reads at most this many children. */
const MAX_CHILDREN = 500;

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
    if (!res.ok) throw new JiraError(`Jira ${method} ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
    return res.status === 204 ? undefined : res.json().catch(() => undefined);
  }

  addComment(issueKey: string, text: string): Promise<unknown> {
    return this.call('POST', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`, { body: adf(text) });
  }

  /** The work item's status name and category key (new, indeterminate, done). */
  async status(issueKey: string): Promise<{ name: string; category: string }> {
    const r = (await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=status`)) as
      { fields?: { status?: { name?: string; statusCategory?: { key?: string } } } } | undefined;
    const s = r?.fields?.status;
    return { name: s?.name ?? 'unknown', category: s?.statusCategory?.key ?? 'unknown' };
  }

  /**
   * Where the work item sits in the hierarchy: 0 for stories and tasks, 1 for
   * epics, 2 and up for initiatives and other levels above, -1 for subtasks.
   */
  async level(issueKey: string): Promise<{ type: string; level: number }> {
    const r = (await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=issuetype`)) as
      { fields?: { issuetype?: { name?: string; hierarchyLevel?: number; subtask?: boolean } } } | undefined;
    const t = r?.fields?.issuetype;
    return { type: t?.name ?? 'work item', level: t?.hierarchyLevel ?? (t?.subtask ? -1 : 0) };
  }

  /** The work item's direct children (`parent = KEY`) and whether each is done. */
  async children(issueKey: string): Promise<{ key: string; done: boolean }[]> {
    if (!ISSUE_KEY.test(issueKey)) throw new Error(`not an issue key: ${issueKey.slice(0, 40)}`);
    const out: { key: string; done: boolean }[] = [];
    let nextPageToken: string | undefined;
    do {
      const r = (await this.call('POST', '/rest/api/3/search/jql', {
        jql: `parent = ${issueKey} ORDER BY key`, fields: ['status'], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}),
      })) as { issues?: { key: string; fields?: { status?: { statusCategory?: { key?: string } } } }[]; nextPageToken?: string } | undefined;
      for (const i of r?.issues ?? []) out.push({ key: i.key, done: i.fields?.status?.statusCategory?.key === 'done' });
      nextPageToken = r?.nextPageToken;
    } while (nextPageToken && out.length < MAX_CHILDREN);
    return out;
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

/** Sends one claimed item: move the work item (once), then comment with what happened. */
async function send(outbox: Outbox, item: OutboxItem, jira: JiraClient): Promise<void> {
  let moved = item.moved;
  if (moved === undefined && item.kind !== 'comment') {
    moved = item.kind === 'reopen' ? await jira.reopen(item.issueKey) : await jira.close(item.issueKey);
    outbox.moved(item.id, moved);
  }
  await jira.addComment(item.issueKey, moved ? `${item.text}\n\n${moved}` : item.text);
  outbox.done(item.id);
}

/** Sends what is ready for a site. Returns how many went out and failed. */
export async function drainOutbox(outbox: Outbox, siteId: string, jira: JiraClient, limit = 10): Promise<{ sent: number; failed: number }> {
  let sent = 0; let failed = 0;
  // Different work items in parallel; each work item's own items stay in order.
  await Promise.all(outbox.claim(siteId, limit).map(async (item) => {
    try {
      await send(outbox, item, jira);
      sent++;
    } catch (err) {
      outbox.failed(item.id, err instanceof Error ? err.message : String(err));
      failed++;
    }
  }));
  return { sent, failed };
}
