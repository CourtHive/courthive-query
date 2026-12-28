import { OperatorAccessService } from './operator-access.service';
import { Logger } from '@nestjs/common';

// constants and types
import type { Response as ExpressResponse } from 'express';

const access = new OperatorAccessService();
beforeEach(() => vi.stubEnv('CFS_OPERATOR_BASE_URL', 'https://cfs.example/cfs'));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('forwards the verified bearer to the configured CFS path without following redirects or reusing decisions', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ tournamentIds: ['t'] }))
    .mockResolvedValueOnce(Response.json({ tournamentIds: [] }));
  vi.stubGlobal('fetch', fetch);
  expect(await access.allowed('Bearer fixture', ['t'])).toEqual(new Set(['t']));
  expect(await access.allowed('Bearer fixture', ['t'])).toEqual(new Set());
  const [url, options] = fetch.mock.calls[0];
  expect(url.href).toBe('https://cfs.example/cfs/operator/catalogue-access');
  expect(options).toMatchObject({
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer fixture' },
    body: JSON.stringify({ tournamentIds: ['t'] }),
  });
});

it('fails closed on an unavailable authority or a malformed or unsolicited decision', async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce(Response.json({ tournamentIds: ['other'] }))
    .mockResolvedValueOnce(new Response('invalid'));
  vi.stubGlobal('fetch', fetch);
  for (let i = 0; i < 3; i++)
    await expect(access.allowed('Bearer fixture', ['t'])).rejects.toMatchObject({ status: 503 });
});

it('reads operator routes that are switched off as no official access, and any other failure as unavailable', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Not Found', statusCode: 404 }), { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 410 }));
  vi.stubGlobal('fetch', fetch);
  expect(await access.allowed('Bearer fixture', ['t', 'u'])).toEqual(new Set());
  for (let i = 0; i < 3; i++)
    await expect(access.allowed('Bearer fixture', ['t'])).rejects.toMatchObject({ status: 503 });
});

it('logs the switched-off answer when it starts and when it ends, not on every request', async () => {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const off = () => new Response(null, { status: 404 });
  const on = (ids: string[]) => Response.json({ tournamentIds: ids });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(on(['t']))
      .mockResolvedValueOnce(off())
      .mockResolvedValueOnce(off())
      .mockResolvedValueOnce(on(['t']))
      .mockResolvedValueOnce(on([])),
  );
  await access.allowed('Bearer fixture', ['t']);
  warn.mockClear();
  log.mockClear();
  for (let i = 0; i < 4; i++) await access.allowed('Bearer fixture', ['t']);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain('CFS_OPERATOR_BASE_URL');
  expect(log).toHaveBeenCalledTimes(1);
  warn.mockRestore();
  log.mockRestore();
});

it('passes through throttling and its retry window', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(new Response(null, { status: 429, headers: { 'Retry-After': '12' } })),
  );
  const response = { setHeader: vi.fn() };
  await expect(access.allowed('Bearer fixture', ['t'], response as unknown as ExpressResponse)).rejects.toMatchObject({
    status: 429,
  });
  expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '12');
});
