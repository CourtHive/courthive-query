import { verify } from 'jsonwebtoken';

import { getVerificationEntry, isAsymmetricAlgorithm } from './jwtKeys';

export interface TokenPayload {
  sub?: string;
  userId?: string;
  personId?: string;
  [claim: string]: unknown;
}

export class TokenError extends Error {}

// Read the (unverified) header only to pick the algorithm + key; verify() below
// still cryptographically checks the signature and pins the algorithm.
function decodeHeader(token: string): { alg?: string; kid?: string } | null {
  const segment = token?.split('.')[0];
  if (!segment) return null;
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Dual-accept verifier mirroring the ecosystem's CFS/relay/declarations/AMS
 * verifiers:
 *   - asymmetric tokens (ES256, ES384) verified against the public key
 *     resolved by their `kid` (fail-closed on unknown/absent kid — never fall
 *     back to the HS secret). The method is the KEY's: a token whose header
 *     names another method than its key calls for is refused, so the header
 *     only ever selects a key and never how that key is used;
 *   - HS256 tokens verified against the legacy shared `JWT_SECRET`
 *     (unless JWT_ACCEPT_HS256=false, the drain toggle);
 *   - `alg: none` and any other algorithm hard-rejected (downgrade guard).
 */
export function verifyToken(token: string): TokenPayload {
  const header = decodeHeader(token);
  const alg = header?.alg;
  if (!alg) throw new TokenError('malformed token');
  if (alg === 'none') throw new TokenError('unsigned tokens are not accepted');

  if (isAsymmetricAlgorithm(alg)) {
    const entry = getVerificationEntry(header?.kid);
    if (!entry) throw new TokenError('unknown token signing key');
    if (entry.alg !== alg) throw new TokenError(`token algorithm ${alg} does not match its signing key`);
    try {
      return verify(token, entry.key, { algorithms: [entry.alg] }) as TokenPayload;
    } catch (err: any) {
      throw new TokenError(err?.message ?? 'token verification failed');
    }
  }

  if (alg === 'HS256') {
    if (process.env.JWT_ACCEPT_HS256 === 'false') throw new TokenError('HS256 tokens are no longer accepted');
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new TokenError('no HS256 secret configured');
    try {
      return verify(token, secret, { algorithms: ['HS256'] }) as TokenPayload;
    } catch (err: any) {
      throw new TokenError(err?.message ?? 'token verification failed');
    }
  }

  throw new TokenError(`token algorithm ${alg} is not accepted`);
}
