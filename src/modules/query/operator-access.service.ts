import {
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';

// constants and types
import type { Response } from 'express';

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
    if (upstream.status === 429) {
      const retryAfter = upstream.headers.get('retry-after');
      if (retryAfter) response?.setHeader('Retry-After', retryAfter);
      throw new HttpException('Official scoring access throttled', 429);
    }
    if (!upstream.ok) throw new ServiceUnavailableException('Official scoring access unavailable');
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
