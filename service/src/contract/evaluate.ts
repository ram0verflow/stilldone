import { runCheck, type TargetResolver } from './runners.js';
import type { Contract, Verdict } from './types.js';

/**
 * Runs every check of a contract once. Checks run in parallel; the contract
 * holds only if every check passes. If any check could not tell (sandbox
 * gone, Docker down), the whole verdict is inconclusive.
 */
export async function evaluate(contract: Contract, targets: TargetResolver, now = new Date()): Promise<Verdict> {
  const evidence = await Promise.all(contract.checks.map((c) => runCheck(c, targets, now)));
  const v: Verdict = {
    contractId: contract.id,
    holds: evidence.length > 0 && evidence.every((e) => e.ok),
    evidence,
    at: now.toISOString(),
  };
  if (evidence.some((e) => e.inconclusive)) {
    v.inconclusive = true;
    v.holds = false;
  }
  return v;
}
