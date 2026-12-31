import { createPublicKey, type KeyObject } from 'crypto';
import { Logger } from '@nestjs/common';

/**
 * PUBLIC verify key material — ported from CFS `src/common/auth/jwtKeys.ts`
 * so courthive-query verifies the same HiveID/IdP-minted tokens the rest of the
 * ecosystem does (JWT signing-authority decoupling). Verify-side only — this
 * service never signs.
 *
 * During the dual-accept migration the asymmetric material is OPTIONAL: when the
 * env vars are absent, `getVerificationEntry` reports none and the verifier falls
 * back to the legacy HS256 shared secret (JWT_SECRET).
 *
 * Env: JWT_KID / JWT_PUBLIC_KEY (current, PEM SPKI) + JWT_KID_PREVIOUS /
 *      JWT_PUBLIC_KEY_PREVIOUS (optional, kept during rotation).
 */

/**
 * The signing methods an asymmetric key may use. The method always follows the
 * KEY: a verifier reads it off the public key it found by `kid`. It is never
 * taken from the token, so a token cannot choose how it is checked.
 *
 * One row per accepted key shape. A key of any other shape verifies nothing.
 */
export type AsymmetricAlgorithm = 'ES256' | 'ES384';

const ALGORITHM_BY_EC_CURVE = new Map<string, AsymmetricAlgorithm>([
  ['prime256v1', 'ES256'],
  ['secp384r1', 'ES384'],
]);

const ASYMMETRIC_ALGORITHMS: readonly string[] = [...ALGORITHM_BY_EC_CURVE.values()];

/** The accepted key shapes in words, for a refusal message. */
export const ACCEPTED_KEYS = 'EC P-256 (ES256) and EC P-384 (ES384)';

/** The method `key` verifies with, or undefined when its shape is not accepted. */
export function algorithmForKey(key: KeyObject): AsymmetricAlgorithm | undefined {
  if (key.asymmetricKeyType !== 'ec') return undefined;
  return ALGORITHM_BY_EC_CURVE.get(key.asymmetricKeyDetails?.namedCurve ?? '');
}

/** Whether `alg` names a method some accepted key shape uses. */
export function isAsymmetricAlgorithm(alg: string): alg is AsymmetricAlgorithm {
  return ASYMMETRIC_ALGORITHMS.includes(alg);
}

/** A key's shape in words ("ec secp521r1", "rsa"), for a refusal message. Never key material. */
export function describeKey(key: KeyObject): string {
  const curve = key.asymmetricKeyDetails?.namedCurve;
  return [key.asymmetricKeyType ?? key.type, curve].filter(Boolean).join(' ');
}

export interface PublicKeyEntry {
  kid: string;
  key: KeyObject;
  /** The one method this key verifies, read off the key. */
  alg: AsymmetricAlgorithm;
}

const logger = new Logger('JwtKeys');

let cachedPublic: PublicKeyEntry[] | undefined;

function toEntry(pem: string | undefined, kid: string | undefined): PublicKeyEntry | null {
  if (!pem || !kid) return null;
  // PEM-in-env commonly arrives with literal "\n" escapes (single-line env
  // values); normalise so createPublicKey accepts either form.
  const key = createPublicKey(pem.replace(/\\n/g, '\n'));
  const alg = algorithmForKey(key);
  if (!alg) {
    // Fail closed, and say so once: the entries are memoized, so this is one
    // line per start, not one per request.
    logger.warn(
      `public key "${kid}" is ${describeKey(key)}; accepted: ${ACCEPTED_KEYS}. Tokens naming it are refused.`,
    );
    return null;
  }
  return { kid, key, alg };
}

function getPublicKeys(): PublicKeyEntry[] {
  if (cachedPublic !== undefined) return cachedPublic;
  cachedPublic = [
    toEntry(process.env.JWT_PUBLIC_KEY, process.env.JWT_KID),
    toEntry(process.env.JWT_PUBLIC_KEY_PREVIOUS, process.env.JWT_KID_PREVIOUS),
  ].filter((e): e is PublicKeyEntry => e !== null);
  return cachedPublic;
}

/** Resolve the public key matching `kid`, with its method, or null (fail-closed at the caller). */
export function getVerificationEntry(kid: string | undefined): PublicKeyEntry | null {
  if (!kid) return null;
  return getPublicKeys().find((e) => e.kid === kid) ?? null;
}

/** Test-only: clear the memoized key material so env changes take effect. */
export function resetKeyCacheForTests(): void {
  cachedPublic = undefined;
}
