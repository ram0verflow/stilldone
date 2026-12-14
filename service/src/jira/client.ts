// Minimal Jira REST client for the writes Still Done makes: comments and
// transitions. Uses the app system token so changes show as the app.

export interface JiraClientOptions {
  cloudId: string;
  token: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
}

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
      headers: { authorization: `Bearer ${this.o.token}`, accept: 'application/json', 'content-type': 'application/json' },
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

  async transitions(issueKey: string): Promise<{ id: string; name: string; to: { name: string; statusCategory?: { key: string } } }[]> {
    const r = (await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`)) as { transitions?: never[] };
    return r?.transitions ?? [];
  }

  /**
   * Moves the work item out of Done. Prefers a transition named like
   * "Reopen", then one into an in-progress status, then into a to-do status.
   */
  async reopen(issueKey: string): Promise<string | undefined> {
    const ts = await this.transitions(issueKey);
    const pick = ts.find((t) => /reopen/i.test(t.name))
      ?? ts.find((t) => t.to.statusCategory?.key === 'indeterminate')
      ?? ts.find((t) => t.to.statusCategory?.key === 'new');
    if (!pick) return undefined;
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`, { transition: { id: pick.id } });
    return pick.to.name;
  }

  /** Moves the work item into a Done-category status, if a transition exists. */
  async close(issueKey: string): Promise<string | undefined> {
    const ts = await this.transitions(issueKey);
    const pick = ts.find((t) => t.to.statusCategory?.key === 'done');
    if (!pick) return undefined;
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`, { transition: { id: pick.id } });
    return pick.to.name;
  }
}

/** Plain text to Atlassian Document Format, one paragraph per line. */
export function adf(text: string): unknown {
  return {
    type: 'doc', version: 1,
    content: text.split('\n').map((line) => (line.trim()
      ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
      : { type: 'paragraph', content: [] })),
  };
}

/** Sends every pending outbox item for a site. Returns how many went out. */
export async function drainOutbox(
  outbox: import('./outbox.js').Outbox, siteId: string, jira: JiraClient,
): Promise<{ sent: number; failed: number }> {
  let sent = 0; let failed = 0;
  for (const item of outbox.pending(siteId)) {
    try {
      if (item.op.kind === 'reopen') await jira.reopen(item.op.issueKey);
      if (item.op.kind === 'close') await jira.close(item.op.issueKey);
      await jira.addComment(item.op.issueKey, item.op.text);
      outbox.done(item.id);
      sent++;
    } catch (err) {
      outbox.failed(item.id, err instanceof Error ? err.message : String(err));
      failed++;
    }
  }
  return { sent, failed };
}
