import { createPublicKey, type KeyObject } from 'crypto';

/**
 * ES256 PUBLIC verify key material — ported from CFS `src/common/auth/jwtKeys.ts`
 * so courthive-query verifies the same HiveID/IdP-minted tokens the rest of the
 * ecosystem does (JWT signing-authority decoupling). Verify-side only — this
 * service never signs.
 *
 * During the dual-accept migration the asymmetric material is OPTIONAL: when the
 * env vars are absent, `getVerificationKey` reports none and the verifier falls
 * back to the legacy HS256 shared secret (JWT_SECRET).
 *
 * Env: JWT_KID / JWT_PUBLIC_KEY (current, PEM SPKI) + JWT_KID_PREVIOUS /
 *      JWT_PUBLIC_KEY_PREVIOUS (optional, kept during rotation).
 */
export const JWT_ASYM_ALG = 'ES256' as const;

interface PublicKeyEntry {
  kid: string;
  key: KeyObject;
}

let cachedPublic: PublicKeyEntry[] | undefined;

function toEntry(pem: string | undefined, kid: string | undefined): PublicKeyEntry | null {
  if (!pem || !kid) return null;
  // PEM-in-env commonly arrives with literal "\n" escapes (single-line env
  // values); normalise so createPublicKey accepts either form.
  const key = createPublicKey(pem.replace(/\\n/g, '\n'));
  return { kid, key };
}

function getPublicKeys(): PublicKeyEntry[] {
  if (cachedPublic !== undefined) return cachedPublic;
  cachedPublic = [
    toEntry(process.env.JWT_PUBLIC_KEY, process.env.JWT_KID),
    toEntry(process.env.JWT_PUBLIC_KEY_PREVIOUS, process.env.JWT_KID_PREVIOUS),
  ].filter((e): e is PublicKeyEntry => e !== null);
  return cachedPublic;
}

/** Resolve the public key matching `kid`, or null (fail-closed at the caller). */
export function getVerificationKey(kid: string | undefined): KeyObject | null {
  if (!kid) return null;
  return getPublicKeys().find((e) => e.kid === kid)?.key ?? null;
}

/** Test-only: clear the memoized key material so env changes take effect. */
export function resetKeyCacheForTests(): void {
  cachedPublic = undefined;
}
