import { Inject, Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Client, Pool } from 'pg';

import { FailureThrottle, ThrottleSink } from './failureThrottle';
import { PG_POOL } from '../../storage/postgres.config';

/**
 * Two Postgres notification channels this service shares with CFS. Both carry hints only: a lost notification costs
 * time, never correctness, because the poll still drains the outbox and every reader still asks for its own data.
 *
 *  - `projection_queue_written`, CFS to this service: outbox rows were committed. No payload. CFS sends it AFTER its
 *    commit, in a statement of its own, never from inside the transaction that wrote the rows: a transaction that
 *    notifies holds a cluster-wide lock until its commit is flushed, which would serialise every scoring commit.
 *  - `projection_applied`, this service to whoever listens: the read model now holds the changes for these
 *    tournaments. Payload: a JSON array of tournament ids. A reader told this can read and find the change.
 *
 * The names and payloads are a contract with CFS. Change them in both services or not at all.
 */
export const OUTBOX_WRITTEN_CHANNEL = 'projection_queue_written';
export const PROJECTION_APPLIED_CHANNEL = 'projection_applied';

/** Postgres refuses a payload of 8000 bytes or more. */
const PAYLOAD_LIMIT = 7000;
const RETRY_MS = [1000, 2000, 5000, 15000, 30000];
export const LISTENER_NAME = 'query-outbox-listener';

/** The ids as JSON arrays, each small enough to send. An id too long to send alone is left out. */
export function appliedPayloads(tournamentIds: Iterable<string>): string[] {
  const payloads: string[] = [];
  let batch: string[] = [];
  let size = 2;
  for (const id of new Set(tournamentIds)) {
    const cost = Buffer.byteLength(JSON.stringify(id)) + 1;
    if (cost + 2 > PAYLOAD_LIMIT) continue;
    if (batch.length && size + cost > PAYLOAD_LIMIT) {
      payloads.push(JSON.stringify(batch));
      batch = [];
      size = 2;
    }
    batch.push(id);
    size += cost;
  }
  if (batch.length) payloads.push(JSON.stringify(batch));
  return payloads;
}

export interface OutboxSignalStatus {
  /** Whether the connection that hears CFS's outbox writes is up. False means the poll alone drains. */
  listening: boolean;
  /** Notifications of outbox writes received since start. */
  wakes: number;
  /** `projection_applied` notifications sent since start. */
  announced: number;
}

/**
 * The connection that hears outbox writes, and the sender of `projection_applied`.
 *
 * LISTEN belongs to one session, so it needs a connection of its own, kept out of the pool. When that connection
 * ends it is opened again with a growing delay, and the listener is told so it can drain once: notifications are not
 * kept for a session that was not there.
 */
@Injectable()
export class OutboxSignals implements OnApplicationShutdown {
  private readonly logger = new Logger(OutboxSignals.name);
  private readonly announceFailures = new FailureThrottle();
  private readonly sink: ThrottleSink = {
    onFailure: (count, message) => this.logger.warn(`projection_applied not sent (${count} in a row): ${message}`),
    onRecovery: (after) => this.logger.log(`projection_applied sent again after ${after} failure(s)`),
  };

  private client: Client | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private onWritten: (() => void) | null = null;
  private listening = false;
  private stopped = false;
  private attempts = 0;
  private wakes = 0;
  private announced = 0;

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /** Start listening. `onWritten` runs for each outbox write heard, and once each time listening starts. */
  listen(onWritten: () => void): void {
    this.onWritten = onWritten;
    void this.connect();
  }

  /** Tell listeners the read model now holds the changes for these tournaments. Never awaited by the drain. */
  announceApplied(tournamentIds: Iterable<string>): void {
    for (const payload of appliedPayloads(tournamentIds)) {
      this.pool.query('SELECT pg_notify($1, $2)', [PROJECTION_APPLIED_CHANNEL, payload]).then(
        () => {
          this.announced += 1;
          this.announceFailures.recordSuccess(this.sink);
        },
        (err: Error) => this.announceFailures.recordFailure(err?.message ?? String(err), this.sink),
      );
    }
  }

  status(): OutboxSignalStatus {
    return { listening: this.listening, wakes: this.wakes, announced: this.announced };
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    const client = this.client;
    this.client = null;
    this.listening = false;
    await client?.end().catch(() => undefined);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const options = this.pool.options;
    // The pool keeps its password out of enumeration, so a spread alone would drop it. The name is how this session
    // is told apart in pg_stat_activity: it sits idle on purpose.
    const client = new Client({
      ...options,
      password: options.password,
      keepAlive: true,
      application_name: LISTENER_NAME,
    });
    this.client = client;
    client.on('error', (err) => this.lost(client, err));
    client.on('end', () => this.lost(client));
    client.on('notification', (message) => {
      if (message.channel !== OUTBOX_WRITTEN_CHANNEL) return;
      this.wakes += 1;
      this.onWritten?.();
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${OUTBOX_WRITTEN_CHANNEL}`);
    } catch (err) {
      this.lost(client, err as Error);
      return;
    }
    if (this.client !== client) return;
    if (this.attempts) this.logger.log('hearing outbox writes again');
    this.attempts = 0;
    this.listening = true;
    // Rows committed while this session was not listening raised nothing it could hear.
    this.onWritten?.();
  }

  private lost(client: Client, err?: Error): void {
    if (this.client !== client) return;
    this.client = null;
    const wasListening = this.listening;
    this.listening = false;
    // A second 'error' on a connection already given up must not find the process without a listener.
    client.removeAllListeners();
    client.on('error', () => undefined);
    client.end().catch(() => undefined);
    if (this.stopped) return;
    const delay = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)];
    if (wasListening || this.attempts === 0) {
      this.logger.warn(
        `not hearing outbox writes (${err?.message ?? 'connection ended'}): the poll alone drains until the ` +
          `connection is back. Retrying in ${delay} ms`,
      );
    }
    this.attempts += 1;
    this.retry = setTimeout(() => void this.connect(), delay);
    this.retry.unref?.();
  }
}
