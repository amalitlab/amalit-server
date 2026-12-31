/**
 * amalit-server#8930 (S6) — the pace of the preflight (20 `names/check` calls a minute) and of the backfill (100 claims a minute): at most `max` turns in any
 * `windowMs`, the caller waits for the next one. The clock is a parameter so a test runs a minute in no time.
 */
export interface PaceClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: PaceClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class Pacer {
  private readonly stamps: number[] = [];

  constructor(private readonly max: number, private readonly clock: PaceClock = realClock, private readonly windowMs = 60_000) {}

  /** Resolves when a turn is free, and takes it. */
  async turn(): Promise<void> {
    for (;;) {
      const t = this.clock.now();
      while (this.stamps.length > 0 && this.stamps[0]! <= t - this.windowMs) this.stamps.shift();
      if (this.stamps.length < this.max) {
        this.stamps.push(t);
        return;
      }
      await this.clock.sleep(Math.max(1, this.stamps[0]! + this.windowMs - t));
    }
  }
}
