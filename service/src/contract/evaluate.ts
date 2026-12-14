import { runCheck, type TargetResolver } from './runners.js';
import type { Contract, Verdict } from './types.js';

/**
 * Runs every check of a contract once. Checks run in parallel; the contract
 * holds only if every check passes.
 */
export async function evaluate(contract: Contract, targets: TargetResolver, now = new Date()): Promise<Verdict> {
  const evidence = await Promise.all(contract.checks.map((c) => runCheck(c, targets, now)));
  return {
    contractId: contract.id,
    holds: evidence.length > 0 && evidence.every((e) => e.ok),
    evidence,
    at: now.toISOString(),
  };
}
