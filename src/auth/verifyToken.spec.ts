import { sign } from 'jsonwebtoken';

import { TokenError, verifyToken } from './verifyToken';
import { resetKeyCacheForTests } from './jwtKeys';

const SECRET = 'test-hs-secret';

describe('verifyToken (dual-accept)', () => {
  const original = { ...process.env };

  beforeEach(() => {
    resetKeyCacheForTests();
    process.env.JWT_SECRET = SECRET;
    delete process.env.JWT_ACCEPT_HS256;
  });

  afterAll(() => {
    process.env = original;
  });

  it('verifies a valid HS256 token and returns the payload', () => {
    const token = sign({ userId: 'u1', personId: 'p1' }, SECRET, { algorithm: 'HS256' });
    const payload = verifyToken(token);
    expect(payload.userId).toBe('u1');
    expect(payload.personId).toBe('p1');
  });

  it('rejects a token signed with the wrong secret', () => {
    const token = sign({ userId: 'u1' }, 'other-secret', { algorithm: 'HS256' });
    expect(() => verifyToken(token)).toThrow(TokenError);
  });

  it('rejects alg:none (downgrade guard)', () => {
    // Hand-craft an alg:none token — header.payload with an empty signature.
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ userId: 'u1' })).toString('base64url');
    expect(() => verifyToken(`${header}.${body}.`)).toThrow(/unsigned/);
  });

  it('rejects HS256 when the drain toggle JWT_ACCEPT_HS256=false is set', () => {
    process.env.JWT_ACCEPT_HS256 = 'false';
    const token = sign({ userId: 'u1' }, SECRET, { algorithm: 'HS256' });
    expect(() => verifyToken(token)).toThrow(/no longer accepted/);
  });

  it('rejects an ES256 token when no verification key is configured', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: 'x' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ userId: 'u1' })).toString('base64url');
    expect(() => verifyToken(`${header}.${body}.sig`)).toThrow(/unknown token signing key/);
  });

  it('rejects a malformed token', () => {
    expect(() => verifyToken('not-a-jwt')).toThrow(TokenError);
  });
});
