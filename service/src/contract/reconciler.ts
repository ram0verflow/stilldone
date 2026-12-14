import { evaluate } from './evaluate.js';
import type { TargetResolver } from './runners.js';
import type { ContractStatus, ContractStore } from './store.js';
import type { Contract, Verdict } from './types.js';

/** What the reconciler tells the rest of the system. */
export type ReconcileEvent =
  | { type: 'verified'; contract: Contract; verdict: Verdict }
  | { type: 'broke'; contract: Contract; verdict: Verdict; failing: string[] }
  | { type: 'restored'; contract: Contract; verdict: Verdict; brokenForSec: number }
  | { type: 'still_broken'; contract: Contract; verdict: Verdict; failing: string[] };

export interface ReconcilerOptions {
  store: ContractStore;
  /** Resolves a contract's site to the systems its checks run against. */
  targetsFor: (siteId: string) => TargetResolver;
  onEvent: (e: ReconcileEvent) => void | Promise<void>;
  /** A failing verdict is re-run once after this delay before it counts. */
  confirmDelayMs?: number;
  maxConcurrent?: number;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Keeps contracts true over time, like a Kubernetes controller: compare the
 * world with the contract, record evidence, and report every change of state.
 * No AI runs here; the agent is only woken by a 'broke' event.
 */
export class Reconciler {
  private readonly o: Required<ReconcilerOptions>;
  private timer: NodeJS.Timeout | undefined;
  private running = new Set<string>();

  constructor(options: ReconcilerOptions) {
    this.o = {
      confirmDelayMs: 3_000,
      maxConcurrent: 8,
      clock: () => new Date(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...options,
    };
  }

  /** Checks one contract now and applies the resulting state change. */
  async check(contract: Contract): Promise<ContractStatus> {
    const { store } = this.o;
    const targets = this.o.targetsFor(contract.siteId);
    let verdict = await evaluate(contract, targets, this.o.clock());
    const prev = store.status(contract.id) ?? { contractId: contract.id, state: 'unverified' as const, failing: [] };

    // Confirm a new failure once so one dropped packet does not reopen a ticket.
    if (!verdict.holds && prev.state !== 'broken' && prev.state !== 'repairing' && this.o.confirmDelayMs > 0) {
      await this.o.sleep(this.o.confirmDelayMs);
      verdict = await evaluate(contract, targets, this.o.clock());
    }

    store.recordVerdict(verdict);
    const failing = verdict.evidence.filter((e) => !e.ok).map((e) => e.checkId);
    const next: ContractStatus = { ...prev, lastCheckedAt: verdict.at, failing };

    if (verdict.holds) {
      next.state = 'holding';
      delete next.brokeAt;
      store.setStatus(next);
      if (prev.state === 'unverified') await this.o.onEvent({ type: 'verified', contract, verdict });
      else if (prev.state === 'broken' || prev.state === 'repairing') {
        const brokenForSec = prev.brokeAt ? Math.round((Date.parse(verdict.at) - Date.parse(prev.brokeAt)) / 1000) : 0;
        await this.o.onEvent({ type: 'restored', contract, verdict, brokenForSec });
      }
      return next;
    }

    if (prev.state === 'broken' || prev.state === 'repairing') {
      store.setStatus(next);
      await this.o.onEvent({ type: 'still_broken', contract, verdict, failing });
      return next;
    }

    next.state = 'broken';
    next.brokeAt = verdict.at;
    store.setStatus(next);
    await this.o.onEvent({ type: 'broke', contract, verdict, failing });
    return next;
  }

  /** The agent calls this when it starts working on a broken contract. */
  markRepairing(contractId: string): void {
    const s = this.o.store.status(contractId);
    if (s && s.state === 'broken') this.o.store.setStatus({ ...s, state: 'repairing' });
  }

  /** Checks every due contract, at most `maxConcurrent` at once. */
  async tick(): Promise<void> {
    const due = this.o.store.due(this.o.clock()).filter((c) => !this.running.has(c.id));
    const queue = [...due];
    const workers = Array.from({ length: Math.min(this.o.maxConcurrent, queue.length) }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        this.running.add(c.id);
        try {
          await this.check(c);
        } catch (err) {
          console.error(`reconcile ${c.id} failed`, err);
        } finally {
          this.running.delete(c.id);
        }
      }
    });
    await Promise.all(workers);
  }

  start(everyMs = 5_000): void {
    this.stop();
    const loop = async () => {
      await this.tick().catch((err) => console.error('tick failed', err));
      this.timer = setTimeout(loop, everyMs);
    };
    this.timer = setTimeout(loop, 0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
