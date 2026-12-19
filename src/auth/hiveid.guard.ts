import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

import { TokenError, TokenPayload, verifyToken } from './verifyToken';

// Attached to the request by the guard for downstream handlers.
export interface AuthedRequest {
  headers?: { authorization?: string };
  userId?: string;
  personId?: string | null;
  tokenPayload?: TokenPayload;
}

/**
 * Verifies the `Authorization: Bearer <jwt>` HiveID token and attaches the
 * resolved caller identity (`userId`, and `personId` if the token already
 * carries it) to the request. Fail-closed: any missing/invalid token → 401.
 */
@Injectable()
export class HiveIDGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<any>();
    const header: string | undefined = req.headers?.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    if (!token) throw new UnauthorizedException('missing bearer token');

    let payload: TokenPayload;
    try {
      payload = verifyToken(token);
    } catch (err) {
      const message = err instanceof TokenError ? err.message : 'invalid token';
      throw new UnauthorizedException(message);
    }

    const userId = payload.userId ?? payload.sub;
    if (!userId) throw new UnauthorizedException('token has no subject');

    req.userId = userId;
    req.personId = typeof payload.personId === 'string' ? payload.personId : null;
    req.tokenPayload = payload;
    return true;
  }
}
