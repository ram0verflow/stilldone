// An outcome contract states what the world must look like for a Jira work
// item to count as done. The reconciler keeps checking it after "Done".

/** How sure we can be that the outcome holds. */
export type DoneType = 'verified' | 'measured' | 'attested';

export type Expectation =
  | { op: 'eq'; value: string | number | boolean }
  | { op: 'neq'; value: string | number | boolean }
  | { op: 'gte'; value: number }
  | { op: 'lte'; value: number }
  | { op: 'matches'; value: string }
  | { op: 'nonEmpty' };

interface CheckBase {
  id: string;
  /** Plain words shown to people, e.g. "checkout API answers 200". */
  title: string;
  timeoutMs?: number;
}

/** An HTTP request against a service in the sandbox. */
export interface HttpCheck extends CheckBase {
  kind: 'http';
  target: string;
  path: string;
  expectStatus?: number;
  bodyIncludes?: string;
  maxLatencyMs?: number;
}

/**
 * A GET to a public https address a person named, e.g. their real shop's
 * health page. See public.ts for what may be reached.
 */
export interface UrlCheck extends CheckBase {
  kind: 'url';
  url: string;
  expectStatus?: number;
  bodyIncludes?: string;
  maxLatencyMs?: number;
}

/** A SQL query whose first column of the first row is compared. */
export interface SqlCheck extends CheckBase {
  kind: 'sql';
  target: string;
  query: string;
  expect: Expectation;
}

/** A command run inside a sandbox container. */
export interface ExecCheck extends CheckBase {
  kind: 'exec';
  target: string;
  cmd: string[];
  expectExit?: number;
  stdout?: Expectation;
}

/** A person's sign-off, valid until it expires. */
export interface AttestationCheck extends CheckBase {
  kind: 'attestation';
  signedBy?: string;
  signedAt?: string;
  validForDays: number;
}

/**
 * A fact about the work item in Jira, from a fixed set of probes. Nothing a
 * work item says becomes JQL: only its (validated) key is used.
 */
export interface JiraCheck extends CheckBase {
  kind: 'jira';
  /**
   * children-done: every child work item is done, and a child that has its
   * own Still Done contract also holds (the roll-up).
   * no-open-linked-bugs: no linked Bug is still open.
   */
  probe: 'children-done' | 'no-open-linked-bugs';
  issueKey: string;
}

export type Check = HttpCheck | UrlCheck | SqlCheck | ExecCheck | AttestationCheck | JiraCheck;

export interface Contract {
  id: string;
  siteId: string;
  issueKey: string;
  /** The outcome in plain words, taken from the work item. */
  outcome: string;
  type: DoneType;
  checks: Check[];
  /** How often the reconciler re-checks, in seconds. */
  intervalSec: number;
  approvedBy?: string;
  /** The teammate that watches it; none for the generalist. */
  role?: 'pm' | 'sre' | 'qa';
  /** Set up by the sample release tree's button, not approved in an agent chat. */
  sample?: boolean;
  version: number;
  createdAt: string;
}

/** The result of running one check once. */
export interface Evidence {
  checkId: string;
  ok: boolean;
  observed: string;
  expected: string;
  error?: string;
  /**
   * The check could not tell: the sandbox is missing or Docker is down. Says
   * nothing about the outcome, so it never breaks or restores a contract.
   */
  inconclusive?: boolean;
  at: string;
  ms: number;
}

export interface Verdict {
  contractId: string;
  holds: boolean;
  /** True when any check was inconclusive; then `holds` is false and means nothing. */
  inconclusive?: boolean;
  evidence: Evidence[];
  at: string;
}
