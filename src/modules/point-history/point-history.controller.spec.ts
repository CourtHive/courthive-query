import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import { PointHistoryController } from './point-history.controller';
import { PointHistoryStorage } from './point-history.storage';
import { VERSION_CONFLICT } from './types';

function makeController() {
  const appendPoint = vi.fn(async () => ({ version: 2, pointCount: 2 }));
  const saveRuntimeState = vi.fn(async () => ({ version: 4 }));
  const replaceHistory = vi.fn(async () => ({ version: 1 }));
  const getByMatchUpId = vi.fn();
  const listByTournamentId = vi.fn(async () => []);
  const storage = {
    appendPoint,
    saveRuntimeState,
    replaceHistory,
    getByMatchUpId,
    listByTournamentId,
  } as unknown as PointHistoryStorage;
  return {
    controller: new PointHistoryController(storage),
    appendPoint,
    saveRuntimeState,
    replaceHistory,
    getByMatchUpId,
    listByTournamentId,
  };
}

const point = { pointNumber: 1, winningSide: 1 as const };

describe('PointHistoryController.appendPoint', () => {
  it('forwards identity + point to storage and returns its result', async () => {
    const { controller, appendPoint } = makeController();

    const out = await controller.appendPoint('mu-1', {
      tournamentId: 't-1',
      parentMatchUpId: 'team-1',
      matchUpFormat: 'SET3',
      point,
    });

    expect(out).toEqual({ version: 2, pointCount: 2 });
    expect(appendPoint).toHaveBeenCalledWith({
      matchUpId: 'mu-1',
      tournamentId: 't-1',
      parentMatchUpId: 'team-1',
      eventId: null,
      drawId: null,
      matchUpFormat: 'SET3',
      point,
    });
  });

  it('rejects a missing tournamentId', async () => {
    const { controller, appendPoint } = makeController();
    await expect(controller.appendPoint('mu-1', { point })).rejects.toThrow(BadRequestException);
    expect(appendPoint).not.toHaveBeenCalled();
  });

  it('rejects a missing/invalid point', async () => {
    const { controller } = makeController();
    await expect(controller.appendPoint('mu-1', { tournamentId: 't-1' })).rejects.toThrow(BadRequestException);
    await expect(
      controller.appendPoint('mu-1', { tournamentId: 't-1', point: [] as any }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects an empty matchUpId', async () => {
    const { controller } = makeController();
    await expect(controller.appendPoint('', { tournamentId: 't-1', point })).rejects.toThrow(BadRequestException);
  });
});

describe('PointHistoryController.replacePoints', () => {
  const points = [{ pointNumber: 1, winningSide: 1 as const }];

  it('force-replaces with the given points + provenance', async () => {
    const { controller, replaceHistory } = makeController();
    await expect(
      controller.replacePoints('mu-1', { tournamentId: 't-1', points, provenance: 'crowd-promoted' }),
    ).resolves.toEqual({ version: 1 });
    expect(replaceHistory).toHaveBeenCalledWith(
      expect.objectContaining({ matchUpId: 'mu-1', points, provenance: 'crowd-promoted' }),
    );
  });

  it('defaults provenance to official', async () => {
    const { controller, replaceHistory } = makeController();
    await controller.replacePoints('mu-1', { tournamentId: 't-1', points });
    expect(replaceHistory).toHaveBeenCalledWith(expect.objectContaining({ provenance: 'official' }));
  });

  it('rejects a missing tournamentId or non-array points', async () => {
    const { controller } = makeController();
    await expect(controller.replacePoints('mu-1', { points })).rejects.toThrow(BadRequestException);
    await expect(controller.replacePoints('mu-1', { tournamentId: 't-1' })).rejects.toThrow(BadRequestException);
  });
});

describe('PointHistoryController.saveState', () => {
  const rs = { engineState: {}, clocks: { bolt: 500 } };

  it('forwards the envelope to storage and returns the version', async () => {
    const { controller, saveRuntimeState } = makeController();
    await expect(controller.saveState('mu-1', { tournamentId: 't-1', runtimeState: rs, expectedVersion: 3 })).resolves.toEqual({
      version: 4,
    });
    expect(saveRuntimeState).toHaveBeenCalledWith(expect.objectContaining({ matchUpId: 'mu-1', runtimeState: rs, expectedVersion: 3 }));
  });

  it('409s on a version conflict', async () => {
    const { controller, saveRuntimeState } = makeController();
    saveRuntimeState.mockResolvedValue({ error: VERSION_CONFLICT } as any);
    await expect(controller.saveState('mu-1', { tournamentId: 't-1', runtimeState: rs })).rejects.toThrow(ConflictException);
  });

  it('rejects a missing tournamentId or runtimeState', async () => {
    const { controller } = makeController();
    await expect(controller.saveState('mu-1', { runtimeState: rs })).rejects.toThrow(BadRequestException);
    await expect(controller.saveState('mu-1', { tournamentId: 't-1' })).rejects.toThrow(BadRequestException);
    await expect(controller.saveState('mu-1', { tournamentId: 't-1', runtimeState: [] as any })).rejects.toThrow(
      BadRequestException,
    );
  });
});

describe('PointHistoryController.find', () => {
  it('returns the document when present', async () => {
    const { controller, getByMatchUpId } = makeController();
    const doc: any = { matchUpId: 'mu-1', points: [point] };
    getByMatchUpId.mockResolvedValue(doc);
    await expect(controller.find('mu-1')).resolves.toEqual({ document: doc });
    expect(getByMatchUpId).toHaveBeenCalledWith('mu-1');
  });

  it('404s when the matchUp has no stored history', async () => {
    const { controller, getByMatchUpId } = makeController();
    getByMatchUpId.mockResolvedValue(null);
    await expect(controller.find('absent')).rejects.toThrow(NotFoundException);
  });
});

describe('PointHistoryController.list', () => {
  it('returns a tournament\'s documents', async () => {
    const { controller, listByTournamentId } = makeController();
    const docs: any = [{ matchUpId: 'a' }, { matchUpId: 'b' }];
    listByTournamentId.mockResolvedValue(docs);
    await expect(controller.list('t-1')).resolves.toEqual({ documents: docs });
    expect(listByTournamentId).toHaveBeenCalledWith('t-1');
  });

  it('rejects a missing tournamentId', async () => {
    const { controller } = makeController();
    await expect(controller.list(undefined)).rejects.toThrow(BadRequestException);
  });
});
