// The Still Done team: one generalist and three specialists that share a
// catalogue but each own part of it. Each is its own agent in Jira (its own
// connector module, its own app user), so a work item can be assigned to the
// one whose job it is, and several can watch one Initiative's work at once.
// The generalist takes any check; a specialist drafts only its own kinds and
// points the rest to the teammate who owns them.
import type { Check } from '../contract/types.js';

export type Role = 'pm' | 'sre' | 'qa';

interface RoleSpec {
  /** How the agent is named in Jira and in its comments. */
  name: string;
  /** Re-check interval after Done, in seconds. */
  intervalSec: number;
  /** Whether a check is this role's to watch. */
  owns: (c: Check) => boolean;
  /** One line on what it watches, for when it has nothing to draft. */
  watches: string;
}

export const ROLES: Record<Role, RoleSpec> = {
  pm: {
    name: 'Still Done · PM',
    intervalSec: 60,
    // Delivery: the work under an item, the bugs against it, what customers reach, and sign-offs.
    owns: (c) => c.kind === 'jira' || c.kind === 'attestation' || (c.kind === 'url' && !c.maxLatencyMs),
    watches: 'whether the work under a work item is done and stays done, open bugs against it, whether a public page is up, and sign-offs',
  },
  sre: {
    name: 'Still Done · SRE',
    intervalSec: 30,
    // Running systems: database versions, latency budgets, backups that restore.
    owns: (c) => (c.kind === 'sql' && /server_version/.test(c.query)) || c.kind === 'exec'
      || ((c.kind === 'http' || c.kind === 'url') && !!c.maxLatencyMs),
    watches: 'the Postgres version, response time budgets and whether backups restore',
  },
  qa: {
    name: 'Still Done · QA',
    intervalSec: 60,
    // Behaviour: routes answer, data is still there, pages show what they should, no open bugs.
    owns: (c) => (c.kind === 'http' && !c.maxLatencyMs) || (c.kind === 'sql' && !/server_version/.test(c.query))
      || (c.kind === 'url' && (!!c.bodyIncludes || !c.maxLatencyMs)) || (c.kind === 'jira' && c.probe === 'no-open-linked-bugs'),
    watches: 'routes that must answer, data that must not be lost, pages that must show the right text, and open bugs',
  },
};

/** Which teammate owns a check, for pointing a work item to the right one. */
export function ownerOf(c: Check): Role | undefined {
  return (['sre', 'qa', 'pm'] as Role[]).find((r) => ROLES[r].owns(c));
}

/** The name an agent signs with. */
export function agentName(role?: Role): string {
  return role ? ROLES[role].name : 'Still Done';
}

export function isRole(x: unknown): x is Role {
  return x === 'pm' || x === 'sre' || x === 'qa';
}
