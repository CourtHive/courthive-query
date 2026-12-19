import { ProjectionPruneService } from './projection-prune.service';

// A configurable mock pg Pool. Routes queries by a substring of the SQL text so the
// tests can drive the watermark read and successive DELETE batches without a real DB.
interface MockConfig {
  watermark: number;
  deletes: number[]; // rowCount returned by successive DELETE batches
  queueMissing?: boolean;
}

function makePool(cfg: MockConfig) {
  const deleteCalls: { text: string; values: any[] }[] = [];
  let deleteIdx = 0;

  const undefinedTable = () => Object.assign(new Error('relation "projection_queue" does not exist'), { code: '42P01' });

  const query = vi.fn(async (text: string, values?: any[]) => {
    if (text.includes('MIN(last_seq)')) return { rows: [{ watermark: cfg.watermark }] };
    if (text.includes('DELETE FROM projection_queue')) {
      if (cfg.queueMissing) throw undefinedTable();
      deleteCalls.push({ text, values: values ?? [] });
      const rowCount = cfg.deletes[deleteIdx] ?? 0;
      deleteIdx += 1;
      return { rowCount };
    }
    return { rows: [], rowCount: 0 };
  });

  return { pool: { query } as any, deleteCalls };
}

describe('ProjectionPruneService', () => {
  const ENV_KEYS = [
    'PROJECTION_PRUNE_ENABLED',
    'PROJECTION_PRUNE_MS',
    'PROJECTION_PRUNE_RETENTION_DAYS',
    'PROJECTION_PRUNE_BATCH_SIZE',
    'PROJECTION_PRUNE_MAX_BATCHES',
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('prunes applied+old rows and reports the counts', async () => {
    process.env.PROJECTION_PRUNE_BATCH_SIZE = '5000';
    process.env.PROJECTION_PRUNE_RETENTION_DAYS = '7';
    const { pool, deleteCalls } = makePool({ watermark: 900_000, deletes: [3] }); // 3 < batchSize → one pass
    const svc = new ProjectionPruneService(pool);
    await svc.prune();

    expect(deleteCalls).toHaveLength(1);
    // DELETE bound by the watermark, retention days, and batch size
    expect(deleteCalls[0].values).toEqual([900_000, 7, 5000]);
    const status = svc.getStatus();
    expect(status.watermark).toBe(900_000);
    expect(status.lastDeleted).toBe(3);
    expect(status.totalDeleted).toBe(3);
    expect(status.runs).toBe(1);
    expect(status.lastError).toBeNull();
  });

  it('never deletes when the watermark is 0 (no consumer has applied anything)', async () => {
    const { pool, deleteCalls } = makePool({ watermark: 0, deletes: [] });
    const svc = new ProjectionPruneService(pool);
    await svc.prune();

    expect(deleteCalls).toHaveLength(0);
    expect(svc.getStatus().totalDeleted).toBe(0);
  });

  it('deletes in bounded batches until a run drains everything prunable', async () => {
    process.env.PROJECTION_PRUNE_BATCH_SIZE = '2';
    const { pool, deleteCalls } = makePool({ watermark: 100, deletes: [2, 2, 1] }); // stops after the short batch
    const svc = new ProjectionPruneService(pool);
    await svc.prune();

    expect(deleteCalls).toHaveLength(3);
    expect(svc.getStatus().lastDeleted).toBe(5);
  });

  it('respects maxBatchesPerRun as a per-run cap', async () => {
    process.env.PROJECTION_PRUNE_BATCH_SIZE = '2';
    process.env.PROJECTION_PRUNE_MAX_BATCHES = '2';
    const { pool, deleteCalls } = makePool({ watermark: 100, deletes: [2, 2, 2, 2] }); // would loop forever without the cap
    const svc = new ProjectionPruneService(pool);
    await svc.prune();

    expect(deleteCalls).toHaveLength(2); // capped
    expect(svc.getStatus().lastDeleted).toBe(4);
  });

  it('tolerates a missing projection_queue (does not throw, marks queue absent)', async () => {
    const { pool } = makePool({ watermark: 100, deletes: [], queueMissing: true });
    const svc = new ProjectionPruneService(pool);
    await svc.prune();

    const status = svc.getStatus();
    expect(status.queuePresent).toBe(false);
    expect(status.lastError).toBeNull();
    expect(status.totalDeleted).toBe(0);
  });
});
