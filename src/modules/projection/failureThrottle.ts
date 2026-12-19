// Throttled failure logging: never silently drop an
// observability signal, but never spam either. First failure logs, then
// powers-of-10 milestones (10, 100, 1000), then every 50th. A recovery message
// fires on the first success after one or more failures — without it operators
// see the failure spam during an outage but no signal when it clears.

export interface ThrottleSink {
  onFailure(count: number, message: string): void;
  onRecovery(afterFailures: number): void;
}

export class FailureThrottle {
  private consecutive = 0;
  private total = 0;

  get totalFailures(): number {
    return this.total;
  }

  get consecutiveFailures(): number {
    return this.consecutive;
  }

  recordFailure(message: string, sink: ThrottleSink): void {
    this.consecutive += 1;
    this.total += 1;
    if (this.shouldLog(this.consecutive)) sink.onFailure(this.consecutive, message);
  }

  recordSuccess(sink: ThrottleSink): void {
    if (this.consecutive > 0) {
      sink.onRecovery(this.consecutive);
      this.consecutive = 0;
    }
  }

  private shouldLog(count: number): boolean {
    if (count === 1) return true;
    if (count === 10 || count === 100 || count === 1000) return true;
    return count % 50 === 0;
  }
}
