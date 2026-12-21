// The Still Done agent as Jira sees it: assigned a work item, it reads the
// site's sandbox and drafts an outcome contract, waits for a person's
// approval, verifies the outcome, and hands the contract to the reconciler,
// which keeps it true after Done. Jira writes go through the outbox.
import { randomUUID } from 'node:crypto';
import { tx } from '../db.js';
import type { ContractStore } from '../contract/store.js';
import type { Reconciler, ReconcileEvent } from '../contract/reconciler.js';
import type { Contract } from '../contract/types.js';
import type { Outbox } from '../jira/outbox.js';
import { TaskStore, type ContextRecord, type TaskRecord } from '../a2a/tasks.js';
import { dataOf, textOf, type A2AMessage, type A2ATask, type TaskState } from '../a2a/types.js';
import { build, handoffLines, menu, mentions, probes, renderDraft, split, type Draft, type Drafter, type Probe, type SandboxFacts } from './drafter.js';
import { renderEvidence } from './evidence.js';
import { agentName, ROLES, type Role } from './roles.js';

/**
 * Who is asking, from the verified Forge token, never from the body. Jira's
 * agent calls may not carry a user, so `principal` is optional.
 */
export interface Caller {
  siteId: string;
  principal?: string;
  /** Which teammate Jira called, from the module key in the token; none for the generalist. */
  role?: Role;
}

export interface AgentOptions {
  tasks: TaskStore;
  contracts: ContractStore;
  reconciler: Reconciler;
  outbox: Outbox;
  drafter: Drafter;
  /** Makes sure the site's sandbox exists (may take a few seconds the first time). */
  prepare: (siteId: string) => Promise<void>;
  /** What the site's sandbox has right now. */
  facts: (siteId: string) => Promise<SandboxFacts>;
  /** The work item's type and child count from Jira, when a token is at hand. */
  workItem?: (siteId: string, issueKey: string) => Promise<{ issueType?: string; childCount?: number } | undefined>;
  maxContractsPerSite?: number;
  clock?: () => Date;
}

/** A draft waiting for approval. */
export interface Pending {
  issueKey: string;
  outcome: string;
  probes: Probe[];
  intervalSec: number;
  /** Checks the work item asks for that another teammate owns. */
  handoff?: Draft['handoff'];
}

/** A work item to watch without a chat, e.g. one of the sample release tree's. */
export interface Adoption {
  issueKey: string;
  summary: string;
  description?: string;
  issueType?: string;
  childCount?: number;
  role?: Role;
}

/** Said under every comment on a contract the sample release tree set up. */
const SAMPLE_NOTE = 'These checks were set up by the sample release tree, the ones this agent drafts for this work item. Assign it to the agent to draft and approve your own.';

const APPROVE = new Set(['approve', 'approved', 'yes', 'y', 'ok', 'okay', 'lgtm', 'go', 'go ahead', 'ship it', 'sounds good', '👍']);
const DECLINE = new Set(['no', 'n', 'cancel', 'stop', 'reject', 'decline', 'nevermind', 'never mind']);
const HELP = 'Reply "approve" to start. To change it: "remove 2", "every 5 min", or say what else to check, e.g. "and table orders" or "not the health endpoint".';

export class StillDoneAgent {
  private inflight = new Set<Promise<unknown>>();
  private clock: () => Date;
  private maxContracts: number;

  constructor(private o: AgentOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.maxContracts = o.maxContractsPerSite ?? 25;
  }

  /** Waits for background work started by messages. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  async sendMessage(msg: A2AMessage, caller: Caller): Promise<A2ATask> {
    if (msg.contextId) {
      const ctx = this.o.tasks.context(msg.contextId, caller.siteId);
      // A conversation belongs to the teammate it started with.
      if (!ctx || (caller.principal && caller.principal !== ctx.userAccountId) || ctx.role !== caller.role) {
        // Never mint a new context for a message that names one.
        return this.save(caller.siteId, { id: randomUUID(), contextId: msg.contextId }, 'TASK_STATE_COMPLETED',
          "I don't have this conversation any more. Assign the work item to Still Done again to start over.");
      }
      const latest = this.o.tasks.latestInContext(ctx.id, caller.siteId);
      if (latest && TaskStore.isActive(latest.task.status.state)) return this.continueTask(ctx, latest, msg);
      return this.startDraft(ctx, { id: randomUUID(), contextId: ctx.id });
    }

    const data = dataOf(msg);
    const issue = data?.issue;
    const user = caller.principal ?? data?.userAccountId ?? 'unknown';
    if (!issue) {
      const ctx = this.o.tasks.newContext({ siteId: caller.siteId, userAccountId: user, createdAt: this.now(), ...(caller.role ? { role: caller.role } : {}) });
      return this.save(caller.siteId, { id: randomUUID(), contextId: ctx.id }, 'TASK_STATE_COMPLETED',
        'Assign me a Jira work item and I will turn it into an outcome contract: checks that prove the work is done, re-run after Done so the work item reopens itself if the outcome stops being true.');
    }
    const ctx = this.o.tasks.newContext({
      siteId: caller.siteId, userAccountId: user, issueKey: issue.fields.key, createdAt: this.now(), ...(caller.role ? { role: caller.role } : {}),
      summary: issue.fields.summary ?? issue.fields.key,
      ...(issue.fields.description ? { description: issue.fields.description } : {}),
    });
    return this.startDraft(ctx, { id: randomUUID(), contextId: ctx.id });
  }

  getTask(id: string, caller: Caller): A2ATask | undefined {
    const r = this.o.tasks.get(id, caller.siteId);
    if (!r || !this.mayAccess(r, caller)) return undefined;
    return r.task;
  }

  cancelTask(id: string, caller: Caller): A2ATask | 'not_found' | 'not_cancelable' {
    const r = this.o.tasks.get(id, caller.siteId);
    if (!r || !this.mayAccess(r, caller)) return 'not_found';
    if (!TaskStore.isActive(r.task.status.state)) return 'not_cancelable';
    this.o.tasks.clearPending(r.task.id);
    if (r.contractId) {
      this.o.contracts.deactivate(r.contractId);
      // Nothing watches it now, so the workflow validator must stop refusing Done.
      if (r.issueKey) this.o.outbox.add(r.siteId, r.issueKey, 'mark', 'clear');
    }
    return this.save(r.siteId, r.task, 'TASK_STATE_CANCELED', 'Canceled. Nothing is being tracked for this.', r.issueKey);
  }

  /**
   * Turns reconciler events into Jira changes. Runs inside the reconciler's
   * transaction, so it only writes to the outbox: a state change and the Jira
   * update it causes are saved together or not at all.
   */
  onContractEvent(e: ReconcileEvent): void {
    const c = e.contract;
    const evidence = renderEvidence(c, e.verdict);
    if (e.type === 'became_true') {
      this.o.outbox.add(c.siteId, c.issueKey, 'close',
        [`${agentName(c.role)}: the outcome is true now, so ${c.issueKey} is done, with receipts.`, `Outcome: ${c.outcome}`, '', evidence, ...sampleNote(c)].join('\n'));
    } else if (e.type === 'broke') {
      const expired = c.checks.some((x) => x.kind === 'attestation' && e.failing.includes(x.id));
      this.o.outbox.add(c.siteId, c.issueKey, 'reopen', [
        `${agentName(c.role)}: this outcome stopped being true at ${when(e.verdict.at)}.`, `Outcome: ${c.outcome}`, '', evidence, '',
        expired
          ? 'The sign-off expired. Assign the work item to Still Done again to confirm it, or say how it could be checked automatically.'
          : 'Automatic repair is not set up, so a person needs to fix this. I will close it again as soon as the outcome holds.',
        ...sampleNote(c),
      ].join('\n'));
    } else if (e.type === 'not_yet') {
      // No comment: the agent's own reply already says it isn't true yet.
      this.o.outbox.add(c.siteId, c.issueKey, 'mark', '');
    } else if (e.type === 'restored') {
      this.o.outbox.add(c.siteId, c.issueKey, 'close',
        [
          // Say when it broke: a short break can be fixed before its reopen
          // goes out, and then this is the first the reader hears of it.
          `${agentName(c.role)}: the outcome holds again. It stopped being true at ${when(new Date(Date.parse(e.verdict.at) - e.brokenForSec * 1000).toISOString())} and was broken for ${humanSec(e.brokenForSec)}.`,
          `Outcome: ${c.outcome}`, '', evidence, ...sampleNote(c)].join('\n'));
    }
  }

  /** Finishes tasks a restart left mid-flight. Call once at startup. */
  recover(): void {
    for (const r of this.o.tasks.inState('TASK_STATE_WORKING')) {
      const ctx = this.o.tasks.context(r.task.contextId, r.siteId);
      if (r.contractId) this.track(this.finishVerification(r.siteId, r.task, r.contractId));
      else if (ctx) this.track(this.draftInBackground(ctx, r.task));
      else this.save(r.siteId, r.task, 'TASK_STATE_FAILED', 'I was restarted and lost this request. Assign the work item again.', r.issueKey);
    }
  }

  // ---- drafting ----

  private startDraft(ctx: ContextRecord, ids: { id: string; contextId: string }): A2ATask {
    const task = this.save(ctx.siteId, ids, 'TASK_STATE_WORKING', `Reading ${ctx.issueKey ?? 'the work item'} and this site's sandbox…`, ctx.issueKey);
    this.track(this.draftInBackground(ctx, task));
    return task;
  }

  private async draftInBackground(ctx: ContextRecord, task: { id: string; contextId: string }): Promise<void> {
    if (!ctx.issueKey) {
      this.save(ctx.siteId, task, 'TASK_STATE_COMPLETED', 'Assign me a Jira work item to track its outcome.');
      return;
    }
    try {
      await this.o.prepare(ctx.siteId);
      const facts = await this.o.facts(ctx.siteId);
      const item = await this.o.workItem?.(ctx.siteId, ctx.issueKey).catch(() => undefined);
      const input = { siteId: ctx.siteId, issueKey: ctx.issueKey, summary: ctx.summary ?? ctx.issueKey, ...(ctx.description ? { description: ctx.description } : {}), ...item, ...(ctx.role ? { role: ctx.role } : {}) };
      const draft = await this.o.drafter.draft(input, facts);
      const pending: Pending = {
        issueKey: ctx.issueKey, outcome: draft.outcome, intervalSec: draft.intervalSec,
        probes: draft.checks.map((check, i) => ({ check, why: draft.why[i] ?? '' })),
        ...(draft.handoff?.length ? { handoff: draft.handoff } : {}),
      };
      this.ask(ctx, task, pending, facts);
    } catch (e) {
      this.save(ctx.siteId, task, 'TASK_STATE_FAILED', `I couldn't prepare a draft: ${(e as Error).message}. Assign the work item to me again to retry.`, ctx.issueKey);
    }
  }

  /** Shows the draft, or asks what to check when nothing in the work item matched. */
  private ask(ctx: ContextRecord, task: { id: string; contextId: string }, p: Pending, facts: SandboxFacts, notes: string[] = []): void {
    p = onRunner(p, facts);
    this.o.tasks.setPending(task.id, p);
    if (!p.probes.length) {
      const lines = ctx.role
        ? [`Nothing in ${p.issueKey} is mine to watch. As ${ROLES[ctx.role].name} I watch ${ROLES[ctx.role].watches}.`, ...handoffLines(p.handoff).slice(1),
          '', 'Tell me what "done" should mean in those terms, or assign the work item to the teammate named above.']
        : [`I couldn't find anything in ${p.issueKey} that this site's sandbox can check automatically. What should "done" mean? I can check:`, ...menu(facts)];
      this.save(ctx.siteId, task, 'TASK_STATE_INPUT_REQUIRED', [...notes, ...(notes.length ? [''] : []), ...lines].join('\n'), p.issueKey);
      return;
    }
    this.save(ctx.siteId, task, 'TASK_STATE_INPUT_REQUIRED', renderDraft(p.issueKey, toDraft(p), notes), p.issueKey);
  }

  private async continueTask(ctx: ContextRecord, r: TaskRecord, msg: A2AMessage): Promise<A2ATask> {
    const p = this.o.tasks.getPending<Pending>(r.task.id);
    if (r.task.status.state !== 'TASK_STATE_INPUT_REQUIRED' || !p) {
      // Still drafting or verifying: tell them where things are.
      return r.task;
    }
    const text = textOf(msg).trim();
    const word = text.toLowerCase().replace(/[\s.!]+$/, '');
    if (DECLINE.has(word)) {
      this.o.tasks.clearPending(r.task.id);
      // COMPLETED, not REJECTED: Jira shows a rejected task as "paused", as if it waited on someone.
      return this.save(ctx.siteId, r.task, 'TASK_STATE_COMPLETED', `Understood. I won't track an outcome for ${p.issueKey}. Assign it to me again if you change your mind.`, p.issueKey);
    }
    if (APPROVE.has(word)) {
      if (!p.probes.length) return this.save(ctx.siteId, r.task, 'TASK_STATE_INPUT_REQUIRED', `There is nothing to approve yet. ${HELP}`, p.issueKey);
      return this.approve(ctx, r.task, p);
    }
    const facts = await this.o.facts(ctx.siteId);
    const edit = applyEdit(p, text, facts, ctx.role);
    this.ask(ctx, r.task, edit.pending, facts, [edit.note]);
    return this.o.tasks.get(r.task.id, ctx.siteId)!.task;
  }

  /**
   * Watches a work item with the checks its agent would draft, approved
   * without a chat. Only for the sample release tree, whose button says it
   * does this; the contract is marked `sample` so its comments and the panel
   * say so. Returns the contract id, or undefined when nothing could be
   * drafted or the site already tracks all it can.
   */
  async adopt(siteId: string, item: Adoption, approvedBy?: string): Promise<string | undefined> {
    if (this.o.contracts.countActive(siteId) >= this.maxContracts) return undefined;
    await this.o.prepare(siteId);
    const facts = await this.o.facts(siteId);
    const draft = await this.o.drafter.draft({ siteId, ...item }, facts);
    const p = onRunner({ issueKey: item.issueKey, outcome: draft.outcome, intervalSec: draft.intervalSec, probes: draft.checks.map((check, i) => ({ check, why: draft.why[i] ?? '' })) }, facts);
    if (!p.probes.length) return undefined;
    const d = toDraft(p);
    const contract: Contract = {
      id: randomUUID(), siteId, issueKey: item.issueKey, outcome: d.outcome, type: d.type, checks: d.checks, intervalSec: d.intervalSec,
      ...(approvedBy ? { approvedBy } : {}), version: 1, createdAt: this.now(), sample: true, ...(item.role ? { role: item.role } : {}),
    };
    tx(this.o.contracts.db, () => {
      this.o.contracts.save(contract);
      this.o.contracts.supersede(contract);
    });
    // The reconciler keeps checking if this first look fails.
    await this.o.reconciler.check(contract.id).catch(() => undefined);
    return contract.id;
  }

  // ---- approval and verification ----

  private approve(ctx: ContextRecord, task: A2ATask, p: Pending): A2ATask {
    if (this.o.contracts.countActive(ctx.siteId) >= this.maxContracts) {
      return this.save(ctx.siteId, task, 'TASK_STATE_INPUT_REQUIRED',
        `This site already tracks ${this.maxContracts} outcomes, the most it can. Remove Still Done from another work item first, then reply "approve".`, p.issueKey);
    }
    const now = this.now();
    const draft = toDraft(p);
    const contract: Contract = {
      id: randomUUID(), siteId: ctx.siteId, issueKey: p.issueKey, outcome: draft.outcome, type: draft.type,
      // Approving an attested contract is the sign-off: it holds until it expires.
      checks: draft.checks.map((c) => (c.kind === 'attestation' && !c.signedAt ? { ...c, signedBy: ctx.userAccountId, signedAt: now } : c)),
      intervalSec: draft.intervalSec, approvedBy: ctx.userAccountId, version: 1, createdAt: now,
      ...(ctx.role ? { role: ctx.role } : {}),
    };
    const working = tx(this.o.contracts.db, () => {
      this.o.contracts.save(contract);
      // One outcome per work item: a new approval replaces the old contract.
      this.o.contracts.supersede(contract);
      this.o.tasks.clearPending(task.id);
      return this.save(ctx.siteId, task, 'TASK_STATE_WORKING', `Approved. Checking ${p.issueKey} now.`, p.issueKey, contract.id);
    });
    this.track(this.finishVerification(ctx.siteId, working, contract.id));
    return working;
  }

  private async finishVerification(siteId: string, task: { id: string; contextId: string }, contractId: string): Promise<void> {
    const contract = this.o.contracts.get(contractId);
    if (!contract) return;
    try {
      const status = await this.o.reconciler.check(contractId);
      // A cancel may have landed while the checks ran.
      const now = this.o.tasks.get(task.id, siteId);
      if (!now || now.task.status.state !== 'TASK_STATE_WORKING') return;
      const v = this.o.contracts.history(contractId, 1)[0];
      const evidence = v ? renderEvidence(contract, v) : '';
      let text: string;
      if (!status) text = `${contract.issueKey} is no longer tracked.`;
      else if (status.inconclusive) text = `I couldn't check ${contract.issueKey} right now (${v?.evidence[0]?.error ?? 'the sandbox is unavailable'}). I'll keep trying and update the work item.`;
      else if (status.state === 'holding') text = [`Done, with receipts. ${contract.issueKey} is ${contract.type}:`, evidence, '', `I'll keep checking and reopen ${contract.issueKey} if this stops being true.`].join('\n');
      else text = [`Not true yet. ${contract.issueKey} does not hold right now:`, evidence, '', `I'm watching it and will move ${contract.issueKey} to done, with evidence, once it holds.`].join('\n');
      this.save(siteId, task, 'TASK_STATE_COMPLETED', text, contract.issueKey, contractId);
    } catch (err) {
      // The contract is saved and the reconciler keeps checking it, so the request itself succeeded.
      this.save(siteId, task, 'TASK_STATE_COMPLETED', `Approved, but I couldn't run the checks just now (${(err as Error)?.message ?? String(err)}). I'll keep trying and update ${contract.issueKey} with evidence.`, contract.issueKey, contractId);
    }
  }

  // ---- helpers ----

  private mayAccess(r: TaskRecord, caller: Caller): boolean {
    if (!caller.principal) return true;
    const ctx = this.o.tasks.context(r.task.contextId, r.siteId);
    return !ctx || ctx.userAccountId === caller.principal;
  }

  private now(): string {
    return this.clock().toISOString();
  }

  private save(siteId: string, ids: { id: string; contextId: string }, state: TaskState, text: string, issueKey?: string, contractId?: string): A2ATask {
    const now = this.now();
    const task: A2ATask = {
      id: ids.id, contextId: ids.contextId,
      status: { state, timestamp: now, message: { role: 'ROLE_AGENT', parts: [{ text }], messageId: randomUUID(), taskId: ids.id, contextId: ids.contextId } },
    };
    const rec: TaskRecord = { task, siteId, updatedAt: now };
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

function sampleNote(c: Contract): string[] {
  return c.sample ? ['', SAMPLE_NOTE] : [];
}

function toDraft(p: Pending): Draft {
  return { ...build(p.outcome, p.probes, p.intervalSec), ...(p.handoff?.length ? { handoff: p.handoff } : {}) };
}

/**
 * Applies one reply to a draft: "remove 2", "every 5 min", "sign off", or a
 * description of what else to (not) check. Returns the new draft and a note
 * saying what changed, or that nothing did.
 */
export function applyEdit(p: Pending, text: string, facts: SandboxFacts, role?: Role): { pending: Pending; note: string } {
  const t = text.trim();
  const remove = /^(?:remove|drop|delete)\s+((?:#?\d+\s*(?:,|and)?\s*)+)$/i.exec(t);
  if (remove) {
    const idx = new Set([...remove[1]!.matchAll(/\d+/g)].map((m) => Number(m[0]) - 1));
    const kept = p.probes.filter((_, i) => !idx.has(i));
    if (kept.length === p.probes.length) return { pending: p, note: `There is no check ${[...idx].map((i) => i + 1).join(', ')}.` };
    const gone = p.probes.filter((_, i) => idx.has(i)).map((x) => `"${x.check.title}"`);
    return { pending: { ...p, probes: kept }, note: `Removed ${gone.join(', ')}.` };
  }
  const every = /^(?:check\s+)?(?:every|interval)\s+(\d+)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)$/i.exec(t);
  if (every) {
    const n = Number(every[1]);
    const unit = every[2]!.toLowerCase()[0];
    const sec = Math.min(Math.max(unit === 'h' ? n * 3600 : unit === 'm' ? n * 60 : n, 30), 86_400);
    return { pending: { ...p, intervalSec: sec }, note: `I'll check every ${sec >= 3600 ? `${sec / 3600} h` : sec >= 60 ? `${sec / 60} min` : `${sec} s`}.` };
  }
  if (/^(?:sign[\s-]?off|attest(?:ed)?|a person (?:signs off|confirms))$/i.test(t)) {
    return { pending: { ...p, probes: [probes.signOff()] }, note: 'A person signs off on this one; the sign-off expires after 30 days.' };
  }
  const all = mentions(t, facts, { issueKey: p.issueKey });
  // A teammate only adds checks it owns, and says whose the others are.
  const mine = role ? split(role, all.wanted) : { own: all.wanted, handoff: [] };
  const m = { ...all, wanted: mine.own };
  const passOn = handoffLines(mine.handoff).slice(1).join(' ');
  let next = p.probes.filter((x) => !m.unwanted.includes(x.check.id));
  const removedTitles = p.probes.filter((x) => m.unwanted.includes(x.check.id)).map((x) => `"${x.check.title}"`);
  const removed = p.probes.length - next.length;
  // A new time budget or expected text for a check that's already there replaces it in place
  // ("/health within 500 ms" when it said 300). A bare mention doesn't, so it can't drop a budget.
  const sameKind = (x: Probe['check'], w: Probe['check']) => x.id === w.id && (w.kind === 'http' || w.kind === 'url');
  // Only what the reply actually says changes: a new budget keeps the expected text, and a
  // status changes only when the reply names one.
  const saidStatus = /\b[1-5]\d\d\b/.test(t.replace(/https?:\/\/\S+/g, ''));
  type Tunable = { maxLatencyMs?: number; bodyIncludes?: string; expectStatus?: number };
  const changed: Probe[] = [];
  for (const w of m.wanted) {
    const old = next.find((x) => sameKind(x.check, w.check));
    if (!old || (w.check.kind !== 'http' && w.check.kind !== 'url')) continue;
    const o = old.check as Tunable; const n = w.check as Tunable;
    const max = n.maxLatencyMs ?? o.maxLatencyMs;
    const body = n.bodyIncludes ?? o.bodyIncludes;
    const status = saidStatus ? n.expectStatus : o.expectStatus;
    if (max === o.maxLatencyMs && body === o.bodyIncludes && status === o.expectStatus) continue;
    const merged = old.check.kind === 'url'
      ? probes.url(old.check.url, max, { ...(status ? { status } : {}), ...(body ? { contains: body } : {}) })
      : probes.route((old.check as { path: string }).path, max);
    changed.push(merged);
  }
  next = next.map((x) => changed.find((c) => c.check.id === x.check.id) ?? x);
  const added = m.wanted.filter((w) => !next.some((x) => x.check.id === w.check.id));
  next = [...next.filter((x) => x.check.kind !== 'attestation' || !added.length), ...added];
  const refusedNote = [m.refused?.length ? `I won't check ${m.refused.join('; ')}.` : '', passOn].filter(Boolean).join(' ');
  if (!removed && !added.length && !changed.length) {
    return { pending: p, note: refusedNote || `I didn't understand that as a change. ${HELP}` };
  }
  const parts = [];
  if (added.length) parts.push(`added ${added.map((a) => `"${a.check.title}"`).join(', ')}`);
  if (changed.length) parts.push(`changed to ${changed.map((c) => `"${c.check.title}"`).join(', ')}`);
  if (removed) parts.push(`removed ${removedTitles.join(', ')}`);
  return { pending: { ...p, probes: next }, note: [`Changed: ${parts.join('; ')}.`, refusedNote].filter(Boolean).join(' ') };
}

/** "02:45 UTC on 15 Dec 2026": a comment reader shouldn't parse an ISO timestamp. */
export function when(iso: string): string {
  const d = new Date(iso);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const hm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return `${hm} UTC on ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function humanSec(s: number): string {
  if (s < 90) return `${s} seconds`;
  if (s < 5400) return `${Math.round(s / 60)} minutes`;
  return `${Math.round(s / 3600)} hours`;
}

/**
 * With a private-network runner paired, database and app checks run on it,
 * against the team's own systems, instead of in the demo sandbox. Commands
 * never go to a runner, so exec checks are left out.
 */
export function onRunner(p: Pending, facts: SandboxFacts): Pending {
  if (facts.via !== 'runner') return p;
  const probes = p.probes.flatMap((x) => {
    const c = x.check;
    if (c.kind === 'exec') return [];
    if ((c.kind === 'http' || c.kind === 'sql') && !c.target.startsWith('runner:')) {
      return [{ check: { ...c, target: `runner:${c.target}` }, why: `${x.why} It runs on your private runner, inside your network.` }];
    }
    return [x];
  });
  return { ...p, probes };
}
