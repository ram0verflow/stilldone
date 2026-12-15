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
 * A parent work item's children in Jira (found with `parent = issueKey`).
 * - done: there is at least one child, and every child is in a done status;
 * - holding: every child outcome Still Done tracks still holds (children it
 *   doesn't track are left out).
 * Results are counts only: a comment written with the app's access must not
 * name child items its reader may not be allowed to see.
 */
export interface ChildrenCheck extends CheckBase {
  kind: 'children';
  issueKey: string;
  require: 'done' | 'holding';
}

export type Check = HttpCheck | SqlCheck | ExecCheck | AttestationCheck | ChildrenCheck;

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
  /**
   * Roll-ups only: move the parent to Done when every child holds. Off by
   * default, so a parent only gets a comment; a break still reopens it.
   */
  autoClose?: boolean;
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
