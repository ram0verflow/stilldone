// The latest app system token each site sent us, kept in memory only (never
// on disk, never logged), so checks that ask Jira (a roll-up's children) can
// run between requests. Forge only hands us tokens on requests: the agent's
// calls and the scheduled trigger every five minutes. A token is used until
// it expires or Jira refuses it; then those checks are inconclusive until the
// next request brings a new one.

/** Never keep a token longer than this, whatever it says about itself. */
const MAX_AGE_MS = 60 * 60_000;
/** Stop using a token this long before it says it expires. */
const MARGIN_MS = 30_000;

interface Held { token: string; receivedAt: number; expiresAt: number }

export class SystemTokens {
  private held = new Map<string, Held>();
  private announced = new Set<string>();

  constructor(private now: () => number = Date.now, private log: (line: string) => void = (l) => console.log(l)) {}

  remember(siteId: string, token: string): void {
    const now = this.now();
    const exp = expiryOf(token);
    const expiresAt = Math.min(exp !== undefined ? exp - MARGIN_MS : Infinity, now + MAX_AGE_MS);
    const prev = this.held.get(siteId);
    if (prev?.token === token) return;
    this.held.set(siteId, { token, receivedAt: now, expiresAt });
    // How long tokens last decides how often roll-ups can run; say it once per site.
    if (!this.announced.has(siteId)) {
      this.announced.add(siteId);
      this.log(`system token for ${siteId}: ${exp !== undefined ? `says it is valid for ${Math.round((exp - now) / 1000)} s` : 'no expiry in it; using it until Jira refuses it'}`);
    }
  }

  /** A token believed to be valid now, or undefined. */
  get(siteId: string): string | undefined {
    const h = this.held.get(siteId);
    if (!h) return undefined;
    if (this.now() >= h.expiresAt) { this.held.delete(siteId); return undefined; }
    return h.token;
  }

  /** Jira refused the token: drop it and record how long it lasted. */
  rejected(siteId: string, token: string): void {
    const h = this.held.get(siteId);
    if (!h || h.token !== token) return;
    this.held.delete(siteId);
    this.log(`system token for ${siteId} refused by Jira ${Math.round((this.now() - h.receivedAt) / 1000)} s after we got it`);
  }

  forget(siteId: string): void {
    this.held.delete(siteId);
  }
}

/** The `exp` of a JWT, in ms, if the token is one. The signature isn't checked: this only decides when to stop using it. */
export function expiryOf(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof claims.exp === 'number' ? claims.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}
