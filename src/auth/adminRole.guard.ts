import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

/**
 * Requires the caller's verified token to carry a GLOBAL admin role — `admin` or `superadmin`,
 * the `roles[]` JWT claim CFS issues (CFS `roles.ts`). It is the same predicate CFS's own
 * `@Roles([ADMIN, SUPER_ADMIN])` routes use, deliberately: a client gate that admits more than the
 * server it fronts is decoration, and one that admits less hides data from people entitled to it.
 *
 * NOT a provider-scoped or membership check. The operator reads this gates are about SOMEONE ELSE'S
 * team — an operator inspecting a programme it is not a member of is the whole point — so
 * membership is the wrong question. A membership-scoped "my season" belongs beside `/me`, not here.
 *
 * Runs AFTER `HiveIDGuard`, which verifies the token and attaches `req.tokenPayload`; declare them
 * together as `@UseGuards(HiveIDGuard, AdminRoleGuard)`. A CFS admin token carries `userId`, so it
 * satisfies HiveIDGuard's subject requirement even though it has no `personId`.
 *
 * Fail-closed: absent, non-array or foreign roles → 403.
 */
@Injectable()
export class AdminRoleGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<any>();
    const roles = req?.tokenPayload?.roles;
    const isAdmin =
      Array.isArray(roles) &&
      roles.some((role) => typeof role === 'string' && ['admin', 'superadmin'].includes(role.toLowerCase()));
    if (!isAdmin) throw new ForbiddenException('admin role required');
    return true;
  }
}
