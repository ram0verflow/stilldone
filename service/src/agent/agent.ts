// The Still Done agent as Jira sees it: assigned a work item, it drafts an
// outcome contract, waits for a person's approval, verifies the outcome
// against the sandbox, and hands the contract to the reconciler, which keeps
// it true after Done. Long-lived writes to Jira go through the outbox.
import { randomUUID } from 'node:crypto';
import type { ContractStore } from '../contract/store.js';
import type { Reconciler, ReconcileEvent } from '../contract/reconciler.js';
import type { Contract, Verdict } from '../contract/types.js';
import type { Outbox } from '../jira/outbox.js';
import { TaskStore, type TaskRecord } from '../a2a/tasks.js';
import { dataOf, textOf, type A2AMessage, type A2ATask, type TaskState } from '../a2a/types.js';
import { renderDraft, type Draft, type Drafter } from './drafter.js';
import { renderEvidence } from './evidence.js';

/** Who is asking, taken from the verified Forge token, never from the body. */
export interface Caller {
  siteId: string;
  userAccountId: string;
}

/** Repairs a broken outcome. The Bitbucket PR + Pipelines fixer plugs in here. */
export interface Fixer {
  repair(contract: Contract, verdict: Verdict): Promise<{ fixed: boolean; summary: string }>;
}

/** Until the real fixer exists, a broken outcome is reported to a person. */
export const reportOnlyFixer: Fixer = {
  async repair() { return { fixed: false, summary: 'Automatic repair is not set up yet, so a person needs to fix this.' }; },
};

interface Pending {
  issueKey: string;
  summary: string;
  description?: string;
  notes: string[];
  draft?: Draft;
}

export interface AgentOptions {
  tasks: TaskStore;
  contracts: ContractStore;
  reconciler: Reconciler;
  outbox: Outbox;
  drafter: Drafter;
  fixer?: Fixer;
  clock?: () => Date;
}

const APPROVE = /^\s*(approve[d]?|yes|ok(ay)?|lgtm|go( ahead)?|ship it)\b/i;
const DECLINE = /^\s*(no|cancel|stop|reject)\b/i;

export class StillDoneAgent {
  private inflight = new Set<Promise<unknown>>();
  private fixer: Fixer;
  private clock: () => Date;

  constructor(private o: AgentOptions) {
    this.fixer = o.fixer ?? reportOnlyFixer;
    this.clock = o.clock ?? (() => new Date());
  }

  /** Waits for background work started by messages. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  async sendMessage(msg: A2AMessage, caller: Caller): Promise<A2ATask> {
    const data = dataOf(msg);
    const user = caller.userAccountId || data?.userAccountId || 'unknown';
    const who: Caller = { siteId: caller.siteId, userAccountId: user };

    if (msg.contextId) {
      const latest = this.o.tasks.latestInContext(msg.contextId, who.siteId, who.userAccountId);
      if (latest && TaskStore.isActive(latest.task.status.state)) return this.continueTask(latest, msg, who);
      if (latest) return this.retry(latest, msg, who);
    }

    const issue = data?.issue;
    if (!issue) {
      const { taskId, contextId } = this.o.tasks.newIds();
      return this.save(who, { id: taskId, contextId }, 'TASK_STATE_COMPLETED',
        'Assign me a Jira work item and I will turn it into an outcome contract: checks that prove the work is done, re-run after Done so the work item reopens itself if the outcome stops being true.');
    }

    const { taskId, contextId } = this.o.tasks.newIds();
    const p: Pending = { issueKey: issue.fields.key, summary: issue.fields.summary ?? issue.fields.key, notes: [] };
    if (issue.fields.description) p.description = issue.fields.description;
    if (data?.comment?.body) p.notes.push(data.comment.body);
    if (data?.automation?.prompt) p.notes.push(data.automation.prompt);
    return this.draftAndAsk(who, { id: taskId, contextId }, p);
  }

  getTask(id: string, caller: Caller): A2ATask | undefined {
    return this.o.tasks.get(id, caller.siteId)?.task;
  }

  cancelTask(id: string, caller: Caller): A2ATask | 'not_found' | 'not_cancelable' {
    const r = this.o.tasks.get(id, caller.siteId);
    if (!r) return 'not_found';
    if (!TaskStore.isActive(r.task.status.state)) return 'not_cancelable';
    this.o.tasks.clearPending(r.task.id);
    return this.save({ siteId: r.siteId, userAccountId: r.userAccountId }, r.task, 'TASK_STATE_CANCELED',
      'Canceled. Nothing was changed.', r.issueKey, r.contractId);
  }

  /** Reacts to the reconciler. Only failures and recoveries reach Jira. */
  async onContractEvent(e: ReconcileEvent): Promise<void> {
    const { contract: c } = e;
    // Has this contract ever held before the verdict that caused this event?
    const heldBefore = this.o.contracts.history(c.id, 500).slice(1).some((v) => v.holds);
    if (e.type === 'broke') {
      // Not true from the start: the approval reply already said "not true yet", so don't reopen.
      if (!heldBefore) return;
      const fix = await this.fixer.repair(c, e.verdict).catch((err: unknown) => ({ fixed: false, summary: `Repair failed: ${String(err)}` }));
      this.o.outbox.add(c.siteId, {
        kind: 'reopen', issueKey: c.issueKey,
        text: [`Still Done: this outcome stopped being true at ${e.verdict.at}, so I reopened ${c.issueKey}.`,
          `Outcome: ${c.outcome}`, '', renderEvidence(c, e.verdict), '',
          ...(expiredSignOff(c, e.failing) ? ['The sign-off expired. Assign the work item to Still Done again to confirm it, or tell me how the outcome could be checked automatically so nobody has to sign again.'] : []),
          fix.summary].join('\n'),
      });
      if (!fix.fixed) return;
      this.o.reconciler.markRepairing(c.id);
    }
    if (e.type === 'restored') {
      this.o.outbox.add(c.siteId, {
        kind: 'close', issueKey: c.issueKey,
        text: [heldBefore
          ? `Still Done: the outcome holds again after ${humanSec(e.brokenForSec)}.`
          : `Still Done: the outcome is true now, so ${c.issueKey} is done, with receipts.`, '', renderEvidence(c, e.verdict)].join('\n'),
      });
    }
  }

  // ---- internals ----

  private async draftAndAsk(who: Caller, ids: { id: string; contextId: string }, p: Pending): Promise<A2ATask> {
    const input = { siteId: who.siteId, issueKey: p.issueKey, summary: p.summary, notes: p.notes, ...(p.description ? { description: p.description } : {}) };
    const draft = await this.o.drafter.draft(input);
    p.draft = draft;
    this.o.tasks.setPending(ids.id, p);
    return this.save(who, ids, 'TASK_STATE_INPUT_REQUIRED', renderDraft(p.issueKey, draft), p.issueKey);
  }

  private async continueTask(r: TaskRecord, msg: A2AMessage, who: Caller): Promise<A2ATask> {
    const text = textOf(msg).trim();
    const p = this.o.tasks.getPending<Pending>(r.task.id);
    if (r.task.status.state !== 'TASK_STATE_INPUT_REQUIRED' || !p || !p.draft) {
      return this.save(who, r.task, r.task.status.state, `${r.task.status.message.parts.map((x) => ('text' in x ? x.text : '')).join('')}`, r.issueKey, r.contractId);
    }
    if (DECLINE.test(text)) {
      this.o.tasks.clearPending(r.task.id);
      return this.save(who, r.task, 'TASK_STATE_REJECTED', `Understood. I won't track an outcome for ${p.issueKey}.`, p.issueKey);
    }
    if (!APPROVE.test(text)) {
      p.notes.push(text);
      return this.draftAndAsk(who, r.task, p);
    }

    this.o.tasks.clearPending(r.task.id);
    const draft = p.draft;
    const now = this.clock().toISOString();
    const contract: Contract = {
      id: randomUUID(), siteId: who.siteId, issueKey: p.issueKey, outcome: draft.outcome, type: draft.type,
      // Approving an attested contract is the sign-off: it holds until it expires.
      checks: draft.checks.map((c) => (c.kind === 'attestation' && !c.signedAt ? { ...c, signedBy: who.userAccountId, signedAt: now } : c)),
      intervalSec: draft.intervalSec, approvedBy: who.userAccountId, version: 1, createdAt: now,
    };
    this.o.contracts.save(contract);
    const working = this.save(who, r.task, 'TASK_STATE_WORKING', `Approved. Checking ${p.issueKey} against the sandbox now.`, p.issueKey, contract.id);
    this.track(this.verifyAfterApproval(who, working, contract));
    return working;
  }

  private async verifyAfterApproval(who: Caller, task: A2ATask, contract: Contract): Promise<void> {
    try {
      const status = await this.o.reconciler.check(contract);
      const v = this.o.contracts.history(contract.id, 1)[0];
      const evidence = v ? renderEvidence(contract, v) : '';
      if (status.state === 'holding') {
        this.save(who, task, 'TASK_STATE_COMPLETED',
          [`Done, with receipts. ${contract.issueKey} is ${contract.type}:`, evidence, '',
            `I'll keep checking and reopen ${contract.issueKey} if this stops being true.`].join('\n'), contract.issueKey, contract.id);
        return;
      }
      this.save(who, task, 'TASK_STATE_COMPLETED',
        [`Not true yet. ${contract.issueKey} does not hold right now:`, evidence, '',
          `I'm watching it and will close ${contract.issueKey} with evidence once it holds.`].join('\n'), contract.issueKey, contract.id);
    } catch (err) {
      this.save(who, task, 'TASK_STATE_FAILED', `I couldn't run the checks: ${String(err)}`, contract.issueKey, contract.id);
    }
  }

  private retry(r: TaskRecord, msg: A2AMessage, who: Caller): Promise<A2ATask> {
    // A terminal task is never reused: a retry gets a new task in the same context.
    const ids = { id: randomUUID(), contextId: r.task.contextId };
    if (!r.issueKey) {
      return Promise.resolve(this.save(who, ids, 'TASK_STATE_COMPLETED', 'Assign me a Jira work item to track its outcome.'));
    }
    const p: Pending = { issueKey: r.issueKey, summary: r.issueKey, notes: [textOf(msg)] };
    return this.draftAndAsk(who, ids, p);
  }

  private save(who: Caller, ids: { id: string; contextId: string }, state: TaskState, text: string, issueKey?: string, contractId?: string): A2ATask {
    const now = this.clock().toISOString();
    const task: A2ATask = {
      id: ids.id, contextId: ids.contextId,
      status: { state, timestamp: now, message: { role: 'ROLE_AGENT', parts: [{ text }], messageId: randomUUID(), taskId: ids.id, contextId: ids.contextId } },
    };
    const rec: TaskRecord = { task, siteId: who.siteId, userAccountId: who.userAccountId, updatedAt: now };
    if (issueKey) rec.issueKey = issueKey;
    if (contractId) rec.contractId = contractId;
    this.o.tasks.put(rec);
    return task;
  }

  private track(p: Promise<unknown>): void {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }
}

function humanSec(s: number): string {
  if (s < 90) return `${s} seconds`;
  if (s < 5400) return `${Math.round(s / 60)} minutes`;
  return `${Math.round(s / 3600)} hours`;
}

function expiredSignOff(c: Contract, failing: string[]): boolean {
  return c.checks.some((x) => x.kind === 'attestation' && failing.includes(x.id));
}
