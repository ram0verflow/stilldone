// Reading Jira between requests, with the latest system token a site sent.
// Anything that goes wrong (no token yet, a refused token, Jira down) is
// TargetUnavailable: a check that can't ask Jira says nothing about the outcome.
import type { ContractState, ContractStore } from '../contract/store.js';
import { TargetUnavailable, type ChildItem } from '../contract/runners.js';
import { JiraClient, JiraError } from './client.js';
import type { SystemTokens } from './tokens.js';

export interface JiraAccessOptions {
  tokens: SystemTokens;
  contracts: ContractStore;
  clientFor?: (cloudId: string, token: string) => JiraClient;
}

const OUTCOME: Record<ContractState, ChildItem['outcome']> = {
  holding: 'holding', suspect: 'holding', unverified: 'not_yet', not_yet: 'not_yet', broken: 'broken', repairing: 'broken',
};

export class JiraAccess {
  private clientFor: (cloudId: string, token: string) => JiraClient;

  constructor(private o: JiraAccessOptions) {
    this.clientFor = o.clientFor ?? ((cloudId, token) => new JiraClient({ cloudId, token }));
  }

  /** Whether a token is held for the site right now. */
  connected(siteId: string): boolean {
    return !!this.o.tokens.get(siteId);
  }

  private async with<T>(siteId: string, fn: (c: JiraClient) => Promise<T>): Promise<T> {
    const token = this.o.tokens.get(siteId);
    if (!token) throw new TargetUnavailable('waiting for Jira: it sends a fresh token at least every 5 minutes');
    try {
      return await fn(this.clientFor(siteId, token));
    } catch (e) {
      if (e instanceof JiraError && e.status === 401) this.o.tokens.rejected(siteId, token);
      throw new TargetUnavailable(e instanceof Error ? e.message : String(e));
    }
  }

  /** A work item's children, each with the state of the outcome Still Done tracks for it. */
  children(siteId: string, issueKey: string): Promise<ChildItem[]> {
    return this.with(siteId, async (c) => (await c.children(issueKey)).map((k) => {
      const item: ChildItem = { key: k.key, done: k.done };
      const tracked = this.o.contracts.forIssue(siteId, k.key)[0];
      if (tracked) {
        const s = this.o.contracts.status(tracked.id);
        item.outcome = s ? OUTCOME[s.state] : 'unknown';
      }
      return item;
    }));
  }

  level(siteId: string, issueKey: string): Promise<{ type: string; level: number }> {
    return this.with(siteId, (c) => c.level(issueKey));
  }
}
