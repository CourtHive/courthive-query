import { ForbiddenException } from '@nestjs/common';

import { AdminRoleGuard } from './adminRole.guard';

function ctx(tokenPayload: any) {
  return {
    switchToHttp: () => ({ getRequest: () => ({ tokenPayload }) }),
  } as any;
}

describe('AdminRoleGuard', () => {
  const guard = new AdminRoleGuard();

  it('allows superadmin', () => {
    expect(guard.canActivate(ctx({ roles: ['superadmin', 'admin', 'client'] }))).toBe(true);
  });

  it('allows the global admin role', () => {
    expect(guard.canActivate(ctx({ roles: ['client', 'admin'] }))).toBe(true);
  });

  it('is case-insensitive on the role name', () => {
    expect(guard.canActivate(ctx({ roles: ['SuperAdmin'] }))).toBe(true);
  });

  // The roles CFS's own @Roles([ADMIN, SUPER_ADMIN]) refuses must be refused here too, or this
  // gate admits callers the service it fronts would 403 — which is worse than no gate, because it
  // looks like authorisation.
  it('rejects a PROVIDER_ADMIN — a provider-scoped role is not a global one', () => {
    expect(() => guard.canActivate(ctx({ roles: ['client', 'PROVIDER_ADMIN'] }))).toThrow(ForbiddenException);
  });

  it('rejects a provisioner', () => {
    expect(() => guard.canActivate(ctx({ roles: ['provisioner'] }))).toThrow(ForbiddenException);
  });

  it('rejects a plain client', () => {
    expect(() => guard.canActivate(ctx({ roles: ['client'] }))).toThrow(ForbiddenException);
  });

  it('rejects when roles is absent, empty, or not an array', () => {
    expect(() => guard.canActivate(ctx({}))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx({ roles: [] }))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx({ roles: 'admin' }))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx({ roles: [null, 7] }))).toThrow(ForbiddenException);
  });

  it('rejects when there is no token payload at all', () => {
    expect(() => guard.canActivate({ switchToHttp: () => ({ getRequest: () => ({}) }) } as any)).toThrow(
      ForbiddenException,
    );
  });
});
