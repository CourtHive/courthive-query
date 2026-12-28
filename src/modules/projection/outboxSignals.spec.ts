import { appliedPayloads, OUTBOX_WRITTEN_CHANNEL, PROJECTION_APPLIED_CHANNEL } from './outboxSignals';

describe('outbox signals', () => {
  it('keeps the channel names CFS sends and listens on', () => {
    // A contract with CFS: a rename here alone would leave both services signalling nobody.
    expect(OUTBOX_WRITTEN_CHANNEL).toBe('projection_queue_written');
    expect(PROJECTION_APPLIED_CHANNEL).toBe('projection_applied');
  });

  it('sends each tournament once, as a JSON array', () => {
    expect(appliedPayloads(['t1', 't2', 't1'])).toEqual(['["t1","t2"]']);
    expect(appliedPayloads([])).toEqual([]);
  });

  it('splits a long list so that every payload stays under what Postgres accepts', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `tournament-${String(i).padStart(4, '0')}-${'x'.repeat(20)}`);
    const payloads = appliedPayloads(ids);
    expect(payloads.length).toBeGreaterThan(1);
    for (const payload of payloads) expect(Buffer.byteLength(payload)).toBeLessThan(8000);
    expect(payloads.flatMap((payload) => JSON.parse(payload))).toEqual(ids);
  });

  it('leaves out an id too long to send, and still sends the rest', () => {
    expect(appliedPayloads(['a', 'x'.repeat(9000), 'b'])).toEqual(['["a","b"]']);
  });
});
