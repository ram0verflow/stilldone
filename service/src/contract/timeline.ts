// An outcome's history for people: runs of the same result, newest first.
// The store already merges consecutive identical verdicts into one row, so
// each row here is one stretch of "held", "failed" or "couldn't check".
import type { HistoryEntry } from './store.js';
import type { Contract } from './types.js';

export interface TimelineEntry {
  state: 'held' | 'failed' | 'unknown';
  /** When this stretch began (its first verdict). */
  from: string;
  /** The last time a check saw the same result. */
  to: string;
  checks: number;
  /** What failed, in plain words, for a failed stretch (from its first verdict). */
  failing: { title: string; observed: string; expected: string }[];
}

export function timelineOf(contract: Contract, history: HistoryEntry[]): TimelineEntry[] {
  const title = (id: string) => contract.checks.find((c) => c.id === id)?.title ?? id;
  return history.map((h) => {
    const state = h.inconclusive ? 'unknown' : h.holds ? 'held' : 'failed';
    return {
      state, from: h.firstAt ?? h.at, to: h.lastSeenAt ?? h.at, checks: h.seen ?? 1,
      failing: state === 'failed'
        ? h.evidence.filter((e) => !e.ok).map((e) => ({ title: title(e.checkId), observed: e.observed, expected: e.expected }))
        : [],
    };
  });
}
