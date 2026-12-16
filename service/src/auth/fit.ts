// Verifies the Forge Invocation Token (FIT) that Atlassian sends as a bearer
// token on every request to our remote. Uses only node:crypto, so the service
// has no JWT dependency. RS256 only; anything else is rejected.
import { createPublicKey, verify as verifySig, type JsonWebKey, type KeyObject } from 'node:crypto';

export const FORGE_JWKS_URL = 'https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json';
export const FIT_ISSUER = 'forge/invocation-token';

export interface FitClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  app: {
    id: string;
    installationId: string;
    installation?: { contexts?: { name?: string; cloudId?: string; apiBaseUrl?: string }[] };
    module?: { type?: string; key?: string };
    environment?: { id?: string; type?: string };
  };
  context?: { cloudId?: string; siteUrl?: string; extension?: { issue?: { key?: string; id?: string }; project?: { key?: string; id?: string } }; jira?: { issueKey?: string } };
  principal?: string;
  icLabel?: string;
}

export class FitError extends Error {}

export type KeySource = (kid: string) => Promise<KeyObject | undefined>;

/** Fetches and caches a JWKS. Refetches when an unknown key id shows up. */
export function jwksKeySource(url = FORGE_JWKS_URL, ttlMs = 60 * 60 * 1000, fetchFn: typeof fetch = fetch): KeySource {
  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;
  let inflight: Promise<void> | undefined;
  const refresh = async () => {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    const next = new Map<string, KeyObject>();
    for (const k of body.keys ?? []) {
      if (k.kid && k.kty === 'RSA') next.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
    }
    keys = next;
    fetchedAt = Date.now();
  };
  return async (kid) => {
    const stale = Date.now() - fetchedAt > ttlMs;
    if (stale || !keys.has(kid)) {
      // One refetch at a time; an unknown kid can't force a fetch storm.
      if (!inflight && (stale || Date.now() - fetchedAt > 30_000)) {
        // A failed refresh keeps the keys we have: Atlassian rotates keys
        // slowly, so a JWKS outage shouldn't lock every site out.
        inflight = refresh()
          .catch((e: unknown) => { console.error(String(e)); if (keys.size) fetchedAt = Date.now() - ttlMs + 60_000; })
          .finally(() => { inflight = undefined; });
      }
      if (inflight) await inflight;
    }
    return keys.get(kid);
  };
}

function b64urlJson<T>(part: string): T {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T;
  } catch {
    throw new FitError('malformed token');
  }
}

export interface VerifyOptions {
  /** Our Forge app id, from the developer console, never from the token. */
  appId: string;
  keys: KeySource;
  now?: () => number;
  clockSkewSec?: number;
}

/** Verifies signature, issuer, audience, expiry and app id. Returns the claims. */
export async function verifyFit(authorization: string | undefined, o: VerifyOptions): Promise<FitClaims> {
  const m = /^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(authorization ?? '');
  if (!m) throw new FitError('missing bearer token');
  const [, h, p, s] = m as unknown as [string, string, string, string];
  const header = b64urlJson<{ alg?: string; kid?: string }>(h);
  if (header.alg !== 'RS256') throw new FitError(`unsupported alg ${String(header.alg)}`);
  if (!header.kid) throw new FitError('no kid');
  const key = await o.keys(header.kid);
  if (!key) throw new FitError('unknown signing key');
  const ok = verifySig('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
  if (!ok) throw new FitError('bad signature');
  const c = b64urlJson<FitClaims>(p);
  const now = Math.floor((o.now ?? Date.now)() / 1000);
  const skew = o.clockSkewSec ?? 30;
  if (c.iss !== FIT_ISSUER) throw new FitError('wrong issuer');
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(o.appId)) throw new FitError('wrong audience');
  if (typeof c.exp !== 'number' || c.exp + skew < now) throw new FitError('expired');
  if (typeof c.nbf === 'number' && c.nbf - skew > now) throw new FitError('not yet valid');
  if (c.app?.id !== o.appId) throw new FitError('wrong app id');
  if (!c.app.installationId) throw new FitError('no installation id');
  return c;
}

/** The Jira site a verified request came from. */
export function cloudIdOf(c: FitClaims): string | undefined {
  return c.context?.cloudId ?? c.app.installation?.contexts?.find((x) => x.cloudId)?.cloudId;
}
