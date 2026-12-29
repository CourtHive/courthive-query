import {
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

// constants and types
import type { Response } from 'express';

const logger = new Logger('OperatorAccessService');
let routesOff = false;

// Logged when the answer changes, not on every request. A wrong base URL also answers 404, and would otherwise
// read as "nobody has access" with nothing to say why. Kept outside the class, which callers stand in for by shape.
function noteRoutes(off: boolean) {
  if (off === routesOff) return;
  routesOff = off;
  if (off)
    logger.warn(
      'CFS answered 404 on operator/catalogue-access: official operator access is switched off there, or ' +
        'CFS_OPERATOR_BASE_URL does not reach it. Operators are served as accounts without official access.',
    );
  else logger.log('CFS operator routes answer again: official operator access is served');
}

/** Ask the same CFS authority used on official match reads and writes. Decisions are request-local. */
@Injectable()
export class OperatorAccessService {
  async allowed(authorization: string | undefined, candidateIds: string[], response?: Response): Promise<Set<string>> {
    if (!authorization?.startsWith('Bearer ')) throw new UnauthorizedException();
    const base = process.env.CFS_OPERATOR_BASE_URL;
    if (!base) throw new ServiceUnavailableException('Official scoring access unavailable');
    let upstream: globalThis.Response;
    try {
      upstream = await fetch(new URL('operator/catalogue-access', base.replace(/\/?$/, '/')), {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ tournamentIds: candidateIds }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new ServiceUnavailableException('Official scoring access unavailable');
    }
    if (upstream.status === 401) throw new UnauthorizedException();
    if (upstream.status === 403) throw new ForbiddenException();
    // CFS answers 404 on its operator routes while official operator access is switched off there. That is a setting,
    // not an outage: nobody holds official access, so the answer is the one an account without a grant gets.
    if (upstream.status === 404) {
      noteRoutes(true);
      return new Set();
    }
    if (upstream.status === 429) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) response?.setHeader('Retry-After', retryAfter);
      throw new HttpException('Official scoring access throttled', 429);
    }
    if (!upstream.ok) throw new ServiceUnavailableException('Official scoring access unavailable');
    noteRoutes(false);
    const reply = await upstream.json().catch(() => null);
    const requested = new Set(candidateIds);
    if (
      !reply ||
      typeof reply !== 'object' ||
      !('tournamentIds' in reply) ||
      !Array.isArray(reply.tournamentIds) ||
      !reply.tournamentIds.every((id: unknown) => typeof id === 'string' && requested.has(id))
    )
      throw new ServiceUnavailableException('Invalid official scoring access response');
    return new Set(reply.tournamentIds);
  }
}
