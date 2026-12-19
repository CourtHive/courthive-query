import { ConflictException, NotFoundException } from '@nestjs/common';

import { QueryService, type DrawBracketResult } from './query.service';
import { BracketController } from './bracket.controller';

// constants and types
import type { BracketView } from '../../contract';

const VIEW: BracketView = {
  tournamentId: 't-1',
  drawId: 'd-1',
  projectionPosition: 1,
  structures: [],
  matchUps: {},
  participants: {},
};

function makeController(result: DrawBracketResult) {
  const getDrawBracket = vi.fn(async () => result);
  const service = { getDrawBracket } as unknown as QueryService;
  return { controller: new BracketController(service), getDrawBracket };
}

describe('BracketController', () => {
  const original = process.env.PUBLIC_VIEWS_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.PUBLIC_VIEWS_ENABLED;
    else process.env.PUBLIC_VIEWS_ENABLED = original;
  });

  it.each([undefined, '', 'false', '0', 'no', 'ture'])(
    'is a 404 when the flag is %s, and reads nothing',
    async (flag) => {
      if (flag === undefined) delete process.env.PUBLIC_VIEWS_ENABLED;
      else process.env.PUBLIC_VIEWS_ENABLED = flag;
      const { controller, getDrawBracket } = makeController({ status: 'ok', view: VIEW });

      await expect(controller.bracket('t-1', 'd-1')).rejects.toThrow(NotFoundException);
      expect(getDrawBracket).not.toHaveBeenCalled();
    },
  );

  describe('with the flag on', () => {
    beforeEach(() => {
      process.env.PUBLIC_VIEWS_ENABLED = 'true';
    });

    it('returns the view', async () => {
      const { controller, getDrawBracket } = makeController({ status: 'ok', view: VIEW });
      await expect(controller.bracket('t-1', 'd-1')).resolves.toBe(VIEW);
      expect(getDrawBracket).toHaveBeenCalledWith('t-1', 'd-1');
    });

    it('is a 404, never an empty 200, when nothing is publicly visible', async () => {
      const { controller } = makeController({ status: 'not-found' });
      await expect(controller.bracket('t-1', 'd-1')).rejects.toThrow(NotFoundException);
    });

    it('is a 409 for a visible tournament that is not completed', async () => {
      const { controller } = makeController({ status: 'not-completed' });
      await expect(controller.bracket('t-1', 'd-1')).rejects.toThrow(ConflictException);
    });
  });
});
