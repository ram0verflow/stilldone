import type { Contract, Verdict } from '../contract/types.js';

/** Evidence as plain lines for a Jira comment or task message. */
export function renderEvidence(contract: Contract, v: Verdict): string {
  return contract.checks.map((c) => {
    const e = v.evidence.find((x) => x.checkId === c.id);
    if (!e) return `- ${c.title}: not run`;
    const mark = e.ok ? 'PASS' : 'FAIL';
    const err = e.error ? ` (${e.error})` : '';
    return `- ${mark} ${c.title}: saw ${e.observed}, expected ${e.expected}${err}`;
  }).join('\n');
}
