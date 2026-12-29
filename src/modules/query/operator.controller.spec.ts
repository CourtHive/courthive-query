import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { OperatorListController } from './operator.controller';
const req = { userId: 'recorder', tokenPayload: { aud: 'admin', providerId: 'provider' } };
it('requires a selected provider in an admin session before listing', async () => {
  const query = vi.fn();
  const controller = new OperatorListController({ query } as never, { allowed: vi.fn() } as never);
  for (const claims of [
    { aud: 'hiveid' },
    { purpose: 'select' },
    { providerId: undefined },
    { providerSelectionRequired: true },
  ]) {
    await expect(
      controller.tournaments({ ...req, tokenPayload: { ...req.tokenPayload, ...claims } }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  }
  expect(query).not.toHaveBeenCalled();
});
it('rejects invalid calendar days before querying', async () => {
  const query = vi.fn();
  const controller = new OperatorListController({ query } as never, { allowed: vi.fn() } as never);
  for (const date of ['2026-02-29', '2026-13-04', '0000-01-01', '']) {
    await expect(controller.day(req, 't', date)).rejects.toBeInstanceOf(BadRequestException);
  }
  expect(query).not.toHaveBeenCalled();
});

it('continues past a full page of denied grants without exposing names or losing the cursor', async () => {
  const denied = Array.from({ length: 101 }, (_, i) => ({
    tournamentId: 'a' + String(i).padStart(3, '0'),
    name: 'Hidden',
  }));
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: denied })
    .mockResolvedValueOnce({ rows: [{ tournamentId: 'z', name: 'Allowed' }] });
  const controller = new OperatorListController({ query } as never, { allowed: async () => new Set(['z']) });
  expect(await controller.tournaments(req)).toEqual([{ tournamentId: 'z', name: 'Allowed' }]);
  expect(query.mock.calls[1][1][2]).toBe('a100');
});

it('answers an operator with grants as an account without official access while the routes are switched off', async () => {
  const rows = [{ tournamentId: 't', name: 'Granted', timeZone: null }];
  const query = vi.fn().mockResolvedValue({ rows });
  const setHeader = vi.fn();
  const off = { allowed: async () => new Set<string>() };
  const controller = new OperatorListController({ query } as never, off as never);
  expect(await controller.tournaments(req)).toEqual([]);
  expect(await controller.day(req, 't', '2026-12-28', '', { setHeader } as never)).toEqual([]);
  expect(await controller.day(req, 't', '2026-12-28', '', { setHeader } as never, 'desk')).toEqual([]);
  expect(setHeader).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenCalledTimes(1);
});
