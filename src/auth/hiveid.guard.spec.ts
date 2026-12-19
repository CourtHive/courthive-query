import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { sign } from 'jsonwebtoken';

import { HiveIDGuard } from './hiveid.guard';

const SECRET = 'test-hs-secret';

function ctxFor(headers: Record<string, string>): { ctx: ExecutionContext; req: any } {
  const req: any = { headers };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { ctx, req };
}

describe('HiveIDGuard', () => {
  const guard = new HiveIDGuard();
  const original = { ...process.env };

  beforeEach(() => {
    process.env.JWT_SECRET = SECRET;
    delete process.env.JWT_ACCEPT_HS256;
  });
  afterAll(() => {
    process.env = original;
  });

  it('attaches userId (+ personId from token) on a valid bearer token', () => {
    const token = sign({ userId: 'u1', personId: 'p9' }, SECRET, { algorithm: 'HS256' });
    const { ctx, req } = ctxFor({ authorization: `Bearer ${token}` });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(req.userId).toBe('u1');
    expect(req.personId).toBe('p9');
  });

  it('falls back to `sub` for the userId and leaves personId null when absent', () => {
    const token = sign({ sub: 'u2' }, SECRET, { algorithm: 'HS256' });
    const { ctx, req } = ctxFor({ authorization: `Bearer ${token}` });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(req.userId).toBe('u2');
    expect(req.personId).toBeNull();
  });

  it('rejects a missing token', () => {
    const { ctx } = ctxFor({});
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects an invalid token', () => {
    const { ctx } = ctxFor({ authorization: 'Bearer garbage.token.here' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });
});
