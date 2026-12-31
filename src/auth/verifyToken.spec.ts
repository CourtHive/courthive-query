import { generateKeyPairSync, type KeyObject } from 'crypto';
import { sign } from 'jsonwebtoken';

import { algorithmForKey, isAsymmetricAlgorithm, resetKeyCacheForTests } from './jwtKeys';
import { TokenError, verifyToken } from './verifyToken';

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

describe("verifyToken (the method is the key's, never the token's)", () => {
  const original = { ...process.env };
  const p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  const p521 = generateKeyPairSync('ec', { namedCurve: 'P-521' });
  const pem = (key: KeyObject): string => key.export({ type: 'spki', format: 'pem' }) as string;

  const signWith = (privateKey: KeyObject, algorithm: 'ES256' | 'ES384' | 'ES512', kid: string): string =>
    sign({ userId: 'u1' }, privateKey, { algorithm, keyid: kid, expiresIn: '2h' });

  /** The same token with header fields changed. The signature is left as it was. */
  const withHeader = (token: string, change: Record<string, unknown>): string => {
    const [h, body, signature] = token.split('.');
    const header = { ...JSON.parse(Buffer.from(h, 'base64url').toString()), ...change };
    return `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${body}.${signature}`;
  };

  beforeEach(() => {
    // The state during a rotation: a P-384 key is current, a P-256 key is the previous one.
    process.env.JWT_SECRET = SECRET;
    process.env.JWT_PUBLIC_KEY = pem(p384.publicKey);
    process.env.JWT_KID = 'kid-384';
    process.env.JWT_PUBLIC_KEY_PREVIOUS = pem(p256.publicKey);
    process.env.JWT_KID_PREVIOUS = 'kid-256';
    delete process.env.JWT_ACCEPT_HS256;
    resetKeyCacheForTests();
  });

  afterAll(() => {
    process.env = original;
    resetKeyCacheForTests();
  });

  it('accepts a token of each key while both are configured', () => {
    expect(verifyToken(signWith(p384.privateKey, 'ES384', 'kid-384')).userId).toBe('u1');
    expect(verifyToken(signWith(p256.privateKey, 'ES256', 'kid-256')).userId).toBe('u1');
  });

  it('still accepts a P-256 key alone, as before', () => {
    process.env.JWT_PUBLIC_KEY = pem(p256.publicKey);
    process.env.JWT_KID = 'kid-256';
    delete process.env.JWT_PUBLIC_KEY_PREVIOUS;
    delete process.env.JWT_KID_PREVIOUS;
    resetKeyCacheForTests();
    expect(verifyToken(signWith(p256.privateKey, 'ES256', 'kid-256')).userId).toBe('u1');
    expect(() => verifyToken(signWith(p384.privateKey, 'ES384', 'kid-384'))).toThrow('unknown token signing key');
  });

  it('refuses a token whose header names another method than its key calls for', () => {
    const es384 = signWith(p384.privateKey, 'ES384', 'kid-384');
    const es256 = signWith(p256.privateKey, 'ES256', 'kid-256');
    expect(() => verifyToken(withHeader(es384, { alg: 'ES256' }))).toThrow(
      'token algorithm ES256 does not match its signing key',
    );
    expect(() => verifyToken(withHeader(es256, { alg: 'ES384' }))).toThrow(
      'token algorithm ES384 does not match its signing key',
    );
  });

  it('refuses a token signed by one key that names the other key', () => {
    const es384 = signWith(p384.privateKey, 'ES384', 'kid-384');
    const es256 = signWith(p256.privateKey, 'ES256', 'kid-256');
    expect(() => verifyToken(withHeader(es384, { kid: 'kid-256' }))).toThrow(
      'token algorithm ES384 does not match its signing key',
    );
    expect(() => verifyToken(withHeader(es256, { kid: 'kid-384' }))).toThrow(
      'token algorithm ES256 does not match its signing key',
    );
  });

  it('refuses a method no accepted key uses, whatever key it names', () => {
    const es384 = signWith(p384.privateKey, 'ES384', 'kid-384');
    for (const alg of ['ES512', 'RS256', 'PS256', 'HS384', 'EdDSA']) {
      expect(() => verifyToken(withHeader(es384, { alg }))).toThrow(`token algorithm ${alg} is not accepted`);
    }
  });

  it('refuses a real ES512 token even when its public key is configured', () => {
    process.env.JWT_PUBLIC_KEY = pem(p521.publicKey);
    process.env.JWT_KID = 'kid-521';
    resetKeyCacheForTests();
    const es512 = signWith(p521.privateKey, 'ES512', 'kid-521');
    expect(() => verifyToken(es512)).toThrow('token algorithm ES512 is not accepted');
    expect(() => verifyToken(withHeader(es512, { alg: 'ES384' }))).toThrow('unknown token signing key');
    // The accepted key beside it keeps working.
    expect(verifyToken(signWith(p256.privateKey, 'ES256', 'kid-256')).userId).toBe('u1');
  });

  it('an HS256 label on a token of an asymmetric key is checked against the secret and fails', () => {
    const es256 = signWith(p256.privateKey, 'ES256', 'kid-256');
    expect(() => verifyToken(withHeader(es256, { alg: 'HS256' }))).toThrow(TokenError);
  });

  it('reads the method off a key, private or public, and off nothing else', () => {
    expect([algorithmForKey(p256.privateKey), algorithmForKey(p256.publicKey)]).toEqual(['ES256', 'ES256']);
    expect([algorithmForKey(p384.privateKey), algorithmForKey(p384.publicKey)]).toEqual(['ES384', 'ES384']);
    expect(algorithmForKey(p521.publicKey)).toBeUndefined();
    expect(algorithmForKey(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey)).toBeUndefined();
    expect(algorithmForKey(generateKeyPairSync('ed25519').publicKey)).toBeUndefined();
    expect(algorithmForKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey)).toBeUndefined();
    expect(['ES256', 'ES384'].map(isAsymmetricAlgorithm)).toEqual([true, true]);
    expect(['ES512', 'RS256', 'HS256', 'EdDSA', 'none', ''].map(isAsymmetricAlgorithm)).toEqual(Array(6).fill(false));
  });
});
