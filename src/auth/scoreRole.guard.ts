import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

/**
 * Requires the caller's verified token to carry the global `score` role — the
 * same role the score-relay's service JWT presents to CFS `/factory/score`
 * (CFS `roles.ts` SCORE = 'score', a `roles[]` JWT claim). Point-by-point ingest
 * is a service-to-service write from the relay, so this gates it to score-role
 * bearers rather than any authenticated user.
 *
 * Runs AFTER `HiveIDGuard` (which verifies the token and attaches
 * `req.tokenPayload`); declare them together as `@UseGuards(HiveIDGuard,
 * ScoreRoleGuard)`. Fail-closed: absent/foreign roles → 403.
 */
@Injectable()
export class ScoreRoleGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<any>();
    const roles = req?.tokenPayload?.roles;
    const hasScore =
      Array.isArray(roles) && roles.some((r) => typeof r === 'string' && r.toLowerCase() === 'score');
    if (!hasScore) throw new ForbiddenException('score role required');
    return true;
  }
}
