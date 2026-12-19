import { planBatch } from './seqGap';

const rows = (...seqs: number[]) =>
  seqs.map((seq) => ({
    seq: String(seq),
    tournament_id: 't',
    op: 'upsert',
    table_name: 'x',
    row_key: {},
    row_data: null,
    topic: null,
  }));
const seqsOf = (plan: ReturnType<typeof planBatch>) => plan.apply.map((r) => Number(r.seq));

describe('planBatch', () => {
  it('applies a contiguous batch whole', () => {
    const plan = planBatch(rows(5, 6, 7), 4, 4);
    expect(seqsOf(plan)).toEqual([5, 6, 7]);
    expect(plan).toMatchObject({ advanceTo: 7, gapSeq: null, skipped: [], horizon: 7 });
  });

  it('stops at the first missing seq', () => {
    const plan = planBatch(rows(5, 6, 8, 9), 4, 4);
    expect(seqsOf(plan)).toEqual([5, 6]);
    expect(plan).toMatchObject({ advanceTo: 6, gapSeq: 7, horizon: 9 });
  });

  it('applies nothing when the first seq after the cursor is missing', () => {
    const plan = planBatch(rows(7, 8), 4, 4);
    expect(plan.apply).toEqual([]);
    expect(plan).toMatchObject({ advanceTo: 4, gapSeq: 5 });
  });

  it('steps over settled gaps and records them as ranges', () => {
    const plan = planBatch(rows(6, 9, 10), 4, 10);
    expect(seqsOf(plan)).toEqual([6, 9, 10]);
    expect(plan.skipped).toEqual([
      [5, 5],
      [7, 8],
    ]);
    expect(plan).toMatchObject({ advanceTo: 10, gapSeq: null });
  });

  it('steps over the settled part of a gap and stops at the unsettled part', () => {
    // Seqs up to 6 are settled; 7 was not known missing when the snapshot was taken.
    const plan = planBatch(rows(9), 4, 6);
    expect(plan.apply).toEqual([]);
    expect(plan.skipped).toEqual([[5, 6]]);
    expect(plan).toMatchObject({ advanceTo: 6, gapSeq: 7 });
  });

  it('reports the cursor as the horizon of an empty batch', () => {
    expect(planBatch([], 4, 4)).toMatchObject({ apply: [], advanceTo: 4, gapSeq: null, horizon: 4 });
  });
});
