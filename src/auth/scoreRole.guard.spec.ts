import { ForbiddenException } from '@nestjs/common';

import { ScoreRoleGuard } from './scoreRole.guard';

function ctx(tokenPayload: any) {
  return {
    switchToHttp: () => ({ getRequest: () => ({ tokenPayload }) }),
  } as any;
}

describe('ScoreRoleGuard', () => {
  const guard = new ScoreRoleGuard();

  it('allows a token carrying the score role', () => {
    expect(guard.canActivate(ctx({ roles: ['client', 'score'] }))).toBe(true);
  });

  it('is case-insensitive on the role name', () => {
    expect(guard.canActivate(ctx({ roles: ['SCORE'] }))).toBe(true);
  });

  it('rejects a token without the score role', () => {
    expect(() => guard.canActivate(ctx({ roles: ['client'] }))).toThrow(ForbiddenException);
  });

  it('rejects when roles is absent or not an array', () => {
    expect(() => guard.canActivate(ctx({}))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx({ roles: 'score' }))).toThrow(ForbiddenException);
  });

  it('rejects when no token payload was attached', () => {
    expect(() => guard.canActivate(ctx(undefined))).toThrow(ForbiddenException);
  });
});
