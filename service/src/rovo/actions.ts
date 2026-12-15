// "Ask Still Done": the native Rovo agent's actions. Rovo's model reads what
// the person says and calls these; they answer only from the check catalogue,
// the site's sandbox and stored contracts, so nothing here is invented. A
// person still approves a contract by assigning the work item to Still Done.
//
// Jira is read with the asking user's own token (x-forge-oauth-user), so an
// answer only ever covers work items that user may see; the app's system token
// could read everything.
import type { Reconciler } from '../contract/reconciler.js';
import type { ContractStatus, ContractStore } from '../contract/store.js';
import type { Contract, Verdict } from '../contract/types.js';
import { menu, mentions, type SandboxFacts } from '../agent/drafter.js';
import { when } from '../agent/agent.js';

/** The Rovo action module keys (forge/manifest.yml) and the route each may call. */
export const ROVO_ACTIONS: Record<string, string> = {
  'propose-checks': '/rovo/propose',
  'explain-outcome': '/rovo/explain',
  'check-now': '/rovo/check',
  'list-broken': '/rovo/broken',
};

export const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

/** What the actions read from Jira, as the asking user. */
export interface JiraReader {
  /** The work item, or undefined if it doesn't exist or the user can't see it. */
  issue(issueKey: string): Promise<{ id: string; key: string; summary: string; description: string; type: string } | undefined>;
  /** Which of these work items the user can see. */
  visible(issueKeys: string[]): Promise<Set<string>>;
}

export interface RovoActionsOptions {
  contracts: ContractStore;
  reconciler: Reconciler;
  /** What the site's sandbox has; may fall back to the template's facts. */
  facts: (siteId: string) => Promise<SandboxFacts>;
}

export class NotVisible extends Error {}

const STATE_WORDS: Record<string, string> = {
  holding: 'holds', broken: 'broken', suspect: 'failed once, checking again', repairing: 'being repaired',
  not_yet: 'not true yet', unverified: 'not checked yet',
};

export class RovoActions {
  constructor(private o: RovoActionsOptions) {}

  /** Proposes checks for a work item from its text plus what the person said. */
  async propose(siteId: string, issueKey: string, request: string, jira: JiraReader) {
    const issue = await this.visibleIssue(issueKey, jira);
    const facts = await this.o.facts(siteId);
    const { wanted, unwanted, refused } = mentions([issue.summary, issue.description, request].join('\n'), facts, { issueKey: issue.key, issueType: issue.type });
    const current = this.activeContract(siteId, issue.key);
    const base = {
      issueKey: issue.key, summary: issue.summary,
      ...(refused?.length ? { notChecked: refused.map((r) => `Won't check ${r}`) } : {}),
      ...(current ? { existingContract: `${issue.key} already has an approved contract: ${current.outcome}. Approving a new one replaces it.` } : {}),
    };
    if (!wanted.length) {
      return {
        ...base, proposal: [],
        answer: `Nothing in ${issue.key} or your request names something Still Done can check automatically here. Say what done should mean using one of these, or have a person sign off.`,
        canCheck: menu(facts),
      };
    }
    return {
      ...base,
      proposal: wanted.map((p, i) => ({ n: i + 1, check: p.check.title, why: p.why })),
      ...(unwanted.length ? { leftOut: `Left out because you asked: ${unwanted.join(', ')}` } : {}),
      typeOfDone: wanted.every((p) => p.check.kind === 'attestation') ? 'attested (a person signs off)' : 'verified (checked automatically)',
      howToApprove: `Assign ${issue.key} to Still Done. It drafts these checks in the work item; reply "approve" there to start. Still Done then re-checks after Done and reopens ${issue.key} with evidence if the outcome stops being true.`,
    };
  }

  /** What done means for a work item, whether it holds, and why it last broke. */
  async explain(siteId: string, issueKey: string, jira: JiraReader) {
    const issue = await this.visibleIssue(issueKey, jira);
    const c = this.activeContract(siteId, issue.key);
    if (!c) return { issueKey: issue.key, answer: `${issue.key} has no outcome contract. Assign it to Still Done to draft one, or ask me to propose checks.` };
    return { issueKey: issue.key, ...this.describe(c, this.o.contracts.status(c.id), this.o.contracts.history(c.id, 1)[0]) };
  }

  /** Runs a work item's checks now and reports the result. */
  async checkNow(siteId: string, issueKey: string, jira: JiraReader) {
    const issue = await this.visibleIssue(issueKey, jira);
    const c = this.activeContract(siteId, issue.key);
    if (!c) return { issueKey: issue.key, answer: `${issue.key} has no outcome contract to check.` };
    const status = await this.o.reconciler.check(c.id);
    return { issueKey: issue.key, checkedNow: true, ...this.describe(c, status, this.o.contracts.history(c.id, 1)[0]) };
  }

  /** Outcomes on this site that don't hold right now, limited to what the user may see. */
  async broken(siteId: string, jira: JiraReader) {
    const rows = this.o.contracts.bySite(siteId)
      .map((c) => ({ c, s: this.o.contracts.status(c.id) }))
      .filter(({ s }) => s && (s.state === 'broken' || s.state === 'suspect' || s.state === 'not_yet' || s.state === 'repairing'));
    if (!rows.length) return { answer: 'Every outcome Still Done watches on this site holds right now.', items: [] };
    const visible = await jira.visible([...new Set(rows.map(({ c }) => c.issueKey))].filter((k) => ISSUE_KEY.test(k)));
    const items = rows.filter(({ c }) => visible.has(c.issueKey)).map(({ c, s }) => ({
      issueKey: c.issueKey, outcome: c.outcome, state: STATE_WORDS[s!.state] ?? s!.state,
      ...(s!.brokeAt ? { since: when(s!.brokeAt) } : {}),
      failing: c.checks.filter((x) => s!.failing.includes(x.id)).map((x) => x.title),
    }));
    return {
      answer: items.length ? `${items.length} outcome(s) don't hold right now.` : 'Nothing you can see is broken right now.',
      items,
    };
  }

  private activeContract(siteId: string, issueKey: string): Contract | undefined {
    return this.o.contracts.forIssue(siteId, issueKey).find((c) => this.o.contracts.isActive(c.id));
  }

  private describe(c: Contract, s: ContractStatus | undefined, v: Verdict | undefined) {
    const state = s?.state ?? 'unverified';
    return {
      outcome: c.outcome, typeOfDone: c.type, state: STATE_WORDS[state] ?? state,
      ...(s?.brokeAt && state !== 'holding' ? { brokeAt: when(s.brokeAt) } : {}),
      ...(s?.lastCheckedAt ? { lastChecked: when(s.lastCheckedAt) } : {}),
      ...(s?.inconclusive ? { note: "The sandbox couldn't be checked on the last try, so nothing changed." } : {}),
      checks: c.checks.map((x) => {
        const e = v?.evidence.find((y) => y.checkId === x.id);
        return { check: x.title, result: !e ? 'not run yet' : e.ok ? 'pass' : 'fail', ...(e ? { saw: e.observed, expected: e.expected } : {}), ...(e?.error && !e.ok ? { error: e.error } : {}) };
      }),
      recheckedEverySeconds: c.intervalSec,
    };
  }

  private async visibleIssue(issueKey: string, jira: JiraReader) {
    if (!ISSUE_KEY.test(issueKey)) throw new NotVisible(`"${issueKey}" is not a work item key.`);
    const issue = await jira.issue(issueKey);
    // The same answer whether the item is missing or hidden, so keys don't leak.
    if (!issue) throw new NotVisible(`I can't find ${issueKey}, or you don't have access to it.`);
    return issue;
  }
}

/** Atlassian Document Format to plain text, one line per block. */
export function adfText(node: unknown): string {
  if (!node || typeof node !== 'object') return typeof node === 'string' ? node : '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === 'text') return n.text ?? '';
  const inner = (n.content ?? []).map(adfText);
  const block = n.type === 'paragraph' || n.type === 'heading' || n.type === 'listItem' || n.type === 'codeBlock';
  return block ? `${inner.join('')}\n` : inner.join('');
}
