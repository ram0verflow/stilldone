// Jira as the app sees it, for checks that read Jira itself (an Epic's
// children, linked bugs). The reconciler runs on a timer with no request in
// hand, so it uses the latest app system token Jira sent this site. Tokens
// are kept in memory only, never written down, and dropped when they expire.
import { TargetUnavailable, type JiraView } from '../contract/runners.js';
import type { JiraClient } from './client.js';

interface Held { token: string; at: number; exp?: number }

export class SystemTokens {
  private m = new Map<string, Held>();
  private logged = new Map<string, number>();
  private maxAgeMs: number;
  private now: () => number;
  private log: (l: string) => void;

  constructor(o: { maxAgeMs?: number; now?: () => number; log?: (l: string) => void } = {}) {
    // Without an expiry in the token, assume it is good for a few minutes:
    // the scheduled trigger brings a fresh one every 5 minutes.
    this.maxAgeMs = o.maxAgeMs ?? 10 * 60_000;
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
  }

  /** Keeps the newest token a request brought for a site. */
  put(siteId: string, token: string): void {
    if (this.m.get(siteId)?.token === token) return;
    const now = this.now();
    const exp = jwtExp(token);
    this.m.set(siteId, { token, at: now, ...(exp ? { exp } : {}) });
    // Records how long Jira's tokens last (no token values), a few per site.
    const n = this.logged.get(siteId) ?? 0;
    if (n < 3) {
      this.logged.set(siteId, n + 1);
      this.log(`system token for site ${siteId.slice(0, 8)}: ${exp ? `valid for ${Math.round((exp - now) / 1000)} s` : 'no expiry in the token'}`);
    }
  }

  /** A token still good for at least 30 s, or undefined. */
  get(siteId: string): string | undefined {
    const h = this.m.get(siteId);
    if (!h) return undefined;
    const now = this.now();
    const stale = h.exp ? now > h.exp - 30_000 : now - h.at > this.maxAgeMs;
    if (stale) { this.m.delete(siteId); return undefined; }
    return h.token;
  }

  drop(siteId: string): void {
    this.m.delete(siteId);
  }
}

/** The `exp` of a JWT in milliseconds, or undefined for an opaque token. */
function jwtExp(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const exp = (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Jira for one site's checks. No token at hand, an expired token or Jira not
 * answering make a check inconclusive (nothing reopens); anything else is a
 * real answer.
 */
export function jiraView(siteId: string, tokens: SystemTokens, clientFor: (token: string) => JiraClient): JiraView {
  const token = tokens.get(siteId);
  if (!token) throw new TargetUnavailable('waiting for a Jira token; one arrives with the next Jira request, within 5 minutes');
  const c = clientFor(token);
  const guard = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/HTTP 401\b/.test(msg)) { tokens.drop(siteId); throw new TargetUnavailable('the Jira token expired; waiting for a fresh one'); }
      if (/HTTP (429|5\d\d)\b|fetch failed|aborted|timeout/i.test(msg)) throw new TargetUnavailable(`Jira did not answer: ${msg.slice(0, 120)}`);
      throw e;
    }
  };
  return {
    children: (key) => guard(() => c.children(key)),
    openLinkedBugs: (key) => guard(() => c.openLinkedBugs(key)),
  };
}
