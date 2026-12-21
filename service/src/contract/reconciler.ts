import { tx } from '../db.js';
import { KeyedLock } from '../util/lock.js';
import { evaluate } from './evaluate.js';
import { TargetUnavailable, type TargetResolver } from './runners.js';
import type { ContractState, ContractStatus, ContractStore } from './store.js';
import type { Contract, Evidence, Verdict } from './types.js';

/**
 * What the reconciler reports. Only changes of state are events:
 * - became_true: a contract that had never held now holds (close the work item)
 * - broke: a holding contract stopped being true, confirmed twice (reopen it)
 * - restored: a broken contract holds again (close it)
 * - not_yet: a new contract's first conclusive check failed (mark the work
 *   item so the workflow validator refuses Done until it holds)
 */
export type ReconcileEvent =
  | { type: 'became_true'; contract: Contract; verdict: Verdict }
  | { type: 'broke'; contract: Contract; verdict: Verdict; failing: string[] }
  | { type: 'restored'; contract: Contract; verdict: Verdict; brokenForSec: number }
  | { type: 'not_yet'; contract: Contract; verdict: Verdict };

export interface ReconcilerOptions {
  store: ContractStore;
  /** The systems a site's checks run against. Throws TargetUnavailable if there are none. */
  targetsFor: (siteId: string) => Promise<TargetResolver>;
  /**
   * Called inside the transaction that records the state change, so it must be
   * synchronous and only write to the same database (e.g. the Jira outbox).
   */
  onEvent: (e: ReconcileEvent) => void;
  /** A holding contract that fails once is checked again this soon before it counts as broken. */
  confirmDelayMs?: number;
  /** Inconclusive or broken contracts are checked again at least this often. */
  retryMs?: number;
  maxConcurrent?: number;
  clock?: () => Date;
}

/**
 * Keeps contracts true over time, like a Kubernetes controller: compare the
 * world with the contract, record evidence, and report every change of state.
 * No AI runs here. Every caller goes through a per-contract lock, so a judge's
 * click and the timer can't check the same contract at once.
 */
export class Reconciler {
  private readonly o: Required<ReconcilerOptions>;
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private lock = new KeyedLock();
  /**
   * One site's checks run one at a time: they share one small sandbox, and
   * checks running side by side slowed each other down enough to fail a
   * latency check ("answers within 500 ms") that holds on its own.
   */
  private siteLock = new KeyedLock();

  constructor(options: ReconcilerOptions) {
    this.o = { confirmDelayMs: 5_000, retryMs: 30_000, maxConcurrent: 8, clock: () => new Date(), ...options };
  }

  /** Checks one contract now and applies the resulting state change. */
  check(contractId: string): Promise<ContractStatus | undefined> {
    return this.lock.run(contractId, () => this.checkLocked(contractId));
  }

  private async checkLocked(contractId: string): Promise<ContractStatus | undefined> {
    const { store } = this.o;
    // Read the latest contract inside the lock: it may have been superseded.
    const contract = store.get(contractId);
    if (!contract || !store.isActive(contractId)) return undefined;
    const verdict = await this.siteLock.run(contract.siteId, () => this.evaluate(contract));
    const now = Date.parse(verdict.at);

    return tx(store.db, () => {
      const prev = store.status(contractId) ?? { contractId, state: 'unverified' as ContractState, failing: [], checks: 0 };
      store.recordVerdict(verdict);
      const next: ContractStatus = { ...prev, lastCheckedAt: verdict.at, checks: prev.checks + 1 };
      delete next.inconclusive;

      if (verdict.inconclusive) {
        // Says nothing about the outcome: keep the state, try again soon.
        next.inconclusive = true;
        store.setStatus(next);
        store.scheduleNext(contractId, now + Math.min(this.o.retryMs, contract.intervalSec * 1000));
        return next;
      }

      const failing = verdict.evidence.filter((e) => !e.ok).map((e) => e.checkId);
      next.failing = failing;
      const event = transition(prev, next, verdict, contract, this.o.confirmDelayMs);
      store.setStatus(next);
      const wait = next.state === 'suspect' ? this.o.confirmDelayMs
        : next.state === 'broken' || next.state === 'repairing' ? Math.min(this.o.retryMs, contract.intervalSec * 1000)
          : contract.intervalSec * 1000;
      store.scheduleNext(contractId, now + wait);
      if (event) this.o.onEvent(event);
      return next;
    });
  }

  private async evaluate(contract: Contract): Promise<Verdict> {
    const at = this.o.clock();
    try {
      return await evaluate(contract, await this.o.targetsFor(contract.siteId), at);
    } catch (e) {
      if (!(e instanceof TargetUnavailable)) throw e;
      const evidence: Evidence[] = contract.checks.map((c) => ({
        checkId: c.id, ok: false, observed: 'could not check', expected: '', error: e.message, inconclusive: true, at: at.toISOString(), ms: 0,
      }));
      return { contractId: contract.id, holds: false, inconclusive: true, evidence, at: at.toISOString() };
    }
  }

  /** The agent calls this when a fixer starts working on a broken contract. */
  markRepairing(contractId: string): void {
    const s = this.o.store.status(contractId);
    if (s && s.state === 'broken') this.o.store.setStatus({ ...s, state: 'repairing' });
  }

  /** Checks due contracts, fairly across sites, at most `maxConcurrent` at once. */
  async tick(): Promise<void> {
    const queue = this.o.store.due(this.o.clock(), this.o.maxConcurrent * 4);
    const workers = Array.from({ length: Math.min(this.o.maxConcurrent, queue.length) }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        await this.check(c.id).catch((err) => console.error(`reconcile ${c.id} failed`, err));
      }
    });
    await Promise.all(workers);
  }

  start(everyMs = 2_000): void {
    this.stop();
    this.stopped = false;
    const loop = async () => {
      await this.tick().catch((err) => console.error('tick failed', err));
      if (!this.stopped) this.timer = setTimeout(loop, everyMs);
    };
    this.timer = setTimeout(loop, 0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** Sets next.state and returns the event the change causes, if any. */
function transition(prev: ContractStatus, next: ContractStatus, v: Verdict, contract: Contract, confirmDelayMs: number): ReconcileEvent | undefined {
  if (v.holds) {
    next.state = 'holding';
    delete next.brokeAt;
    switch (prev.state) {
      case 'unverified':
      case 'not_yet':
        return { type: 'became_true', contract, verdict: v };
      case 'broken':
      case 'repairing': {
        const brokenForSec = prev.brokeAt ? Math.round((Date.parse(v.at) - Date.parse(prev.brokeAt)) / 1000) : 0;
        return { type: 'restored', contract, verdict: v, brokenForSec };
      }
      default:
        return undefined; // holding, or a suspect that cleared
    }
  }
  switch (prev.state) {
    case 'unverified':
      next.state = 'not_yet';
      return { type: 'not_yet', contract, verdict: v };
    case 'not_yet':
      next.state = 'not_yet';
      return undefined;
    case 'holding':
      // One failure is only suspicious; the next check, a few seconds later, decides.
      next.state = 'suspect';
      return undefined;
    case 'suspect':
      // Only a failure at least the confirm delay later counts: two checks a
      // millisecond apart see the same blip.
      if (prev.lastCheckedAt && Date.parse(v.at) - Date.parse(prev.lastCheckedAt) < confirmDelayMs) {
        next.state = 'suspect';
        next.lastCheckedAt = prev.lastCheckedAt;
        return undefined;
      }
      next.state = 'broken';
      next.brokeAt = v.at;
      return { type: 'broke', contract, verdict: v, failing: next.failing };
    default:
      next.state = prev.state; // broken or repairing stays so
      return undefined;
  }
}
