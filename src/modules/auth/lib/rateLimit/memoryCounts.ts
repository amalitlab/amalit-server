/**
 * amalit-server#9622 (design of #1793's counting): while one of the three busy classes is LOG_ONLY, a charged call is counted in
 * this process's memory and goes on: no database statement, no lock, no wait. Every interval the counts are added to the same
 * shared bucket rows the exact path writes, in batches that take their locks in the exact path's order (the config fence, then the
 * subject locks in one numeric order). The policy is read on the same timer, not per call.
 *
 * - A class that is not LOG_ONLY here (ENFORCING), or whose policy this process has not read, is counted exactly as before, call by
 *   call (`admitRateInTx`): nothing that can be enforced is lost. CREDENTIALS and OUTBOUND never come here.
 * - A changed mode takes effect at the next interval, and what memory holds for that class is written first: an exact call of a class
 *   that has just turned ENFORCING waits for that write ({@link RateMemoryCounter.settled}). So a process starts enforcing up to one
 *   interval after the change; until then it counts the class in memory and refuses nothing.
 * - A count keeps one alias per key of this process's keyring, never the subject itself, and the batch picks the aliases of the
 *   manifest it reads under the fence: a key rotation between two writes loses no count and counts none twice.
 * - The window is the one the call was made in, on the database's clock (an offset measured on every policy read).
 * - A write that fails keeps its counts for the next interval; memory holds at most `maxEntries` counts, and what does not fit is
 *   dropped and reported (`rate-limit-memory-dropped`, and {@link RateMemoryCounter.droppedTotal}).
 *
 * What gets less exact: a process that crashes loses at most one interval of counts, and the shared rows lag by one interval. The
 * stop's final write has a time budget (#9709): what does not fit in it is dropped and reported, so the shutdown ends on time.
 */
import { createHmac } from 'node:crypto';
import { DEFAULTS, RateConfigurationError, type EnforcementMode, type FieldClass } from './config.js';
import type { RateIdentity } from './identity.js';

/** The three busy classes this counting applies to; CREDENTIALS and OUTBOUND are counted exactly, always. */
export const RATE_MEMORY_CLASSES: readonly FieldClass[] = ['FAN_OUT_READS', 'WRITES', 'OTHER_READS'];
export function isRateMemoryClass(fieldClass: FieldClass): boolean { return RATE_MEMORY_CLASSES.includes(fieldClass); }

/** A bucket subject's alias under one key: the exact path and this counter compute it with this one function. */
export function rateAlias(keyId: string, key: Buffer, bucketClass: string, dim: string, subject: string): string {
  return `${keyId}:${createHmac('sha256', key).update(JSON.stringify(['v1', bucketClass, dim, subject])).digest('hex')}`;
}

export type RateDimension = 'principal' | 'key' | 'ip';
export interface MemoryPolicy { mode: EnforcementMode; principalLimit: number; keyLimit: number; ipLimit: number }
/** What one policy read gives the counter: each memory class's mode and limits, and the database clock minus this clock. */
export interface RatePolicyView { policies: ReadonlyMap<FieldClass, MemoryPolicy>; clockOffsetMs: number }
/** One count in memory: a bucket (class, dimension, aliases, window) and the units spent on it. */
export interface PendingCount {
  readonly fieldClass: FieldClass;
  readonly bucketClass: string;
  readonly dim: RateDimension;
  /** Key id to alias, one per key of the keyring at the call. */
  readonly aliases: ReadonlyMap<string, string>;
  readonly windowStartMs: number;
  units: bigint;
}
/** The database side. `readPolicies` answers null when the store cannot be reached and throws on a configuration error. */
export interface RateMemoryStore {
  readPolicies(): Promise<RatePolicyView | null>;
  /** Adds one batch to the shared rows, in one transaction, or throws and writes nothing. `timeoutMs` (the stop's budget, #9709) ends the transaction itself, so an abandoned write does not outlive the budget and hold the disconnect. */
  write(batch: readonly PendingCount[], policies: ReadonlyMap<FieldClass, MemoryPolicy> | null, options?: { timeoutMs?: number }): Promise<void>;
}
export interface RateMemorySettings { intervalMs: number; maxEntries: number; batchSize: number }

export const RATE_MEMORY_FLUSH_MS_DEFAULT = 5000;
export const RATE_MEMORY_MAX_ENTRIES_DEFAULT = 100_000;
/** Counts per write transaction: bounds the locks one transaction holds and its statements. */
export const RATE_MEMORY_BATCH_SIZE = 50;
/** Fixed text: names the variables and their ranges, never the value given (as #4527). */
export const RATE_MEMORY_SETTINGS_REFUSAL =
  'Rate limiter configuration is invalid; serving readiness refused. RATE_LIMIT_MEMORY_FLUSH_MS must be a whole number from 100 to 60000 '
  + 'and RATE_LIMIT_MEMORY_MAX_ENTRIES a whole number from 1 to 10000000.';
function wholeNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(raw)) throw new RateConfigurationError(RATE_MEMORY_SETTINGS_REFUSAL);
  const n = Number(raw);
  if (n < min || n > max) throw new RateConfigurationError(RATE_MEMORY_SETTINGS_REFUSAL);
  return n;
}
/** The interval and the memory bound; unset is the default, anything else outside the range refuses the start. */
export function readRateMemorySettings(env: Record<string, string | undefined> = process.env): RateMemorySettings {
  return {
    intervalMs: wholeNumber(env.RATE_LIMIT_MEMORY_FLUSH_MS, RATE_MEMORY_FLUSH_MS_DEFAULT, 100, 60_000),
    maxEntries: wholeNumber(env.RATE_LIMIT_MEMORY_MAX_ENTRIES, RATE_MEMORY_MAX_ENTRIES_DEFAULT, 1, 10_000_000),
    batchSize: RATE_MEMORY_BATCH_SIZE,
  };
}

function countKey(c: Pick<PendingCount, 'bucketClass' | 'dim' | 'windowStartMs' | 'aliases'>): string {
  return `${c.bucketClass}\u0000${c.dim}\u0000${c.windowStartMs}\u0000${[...c.aliases.values()].sort().join(',')}`;
}

/** What the stop wrote and what it dropped on purpose (#9709). */
export interface RateMemoryStopResult { written: number; dropped: number; droppedUnits: bigint }

export class RateMemoryCounter {
  private view: RatePolicyView | null = null;
  private pending = new Map<string, PendingCount>();
  private transitions = new Map<FieldClass, Promise<void>>();
  private ticking: Promise<number> | null = null;
  private stopped = false;
  private droppedSinceReport = 0n;
  /** Units dropped because memory was full, since the start. */
  droppedTotal = 0n;

  constructor(private readonly store: RateMemoryStore, readonly settings: RateMemorySettings, private readonly clock: () => number = Date.now) {}

  /** How many counts memory holds (for tests and the bound). */
  get size(): number { return this.pending.size; }
  /** The mode this process last read for a class, or null before the first read (or after a configuration error). */
  modeOf(fieldClass: FieldClass): EnforcementMode | null { return this.view?.policies.get(fieldClass)?.mode ?? null; }

  /**
   * Counts one admission in memory when its class is a memory class this process last read as LOG_ONLY; returns false (count
   * nothing) otherwise, and the caller counts exactly. `keys` is the keyring the caller has just read.
   */
  count(fieldClass: FieldClass, identity: RateIdentity, units: bigint, countOnly: boolean, keys: ReadonlyMap<string, Buffer>): boolean {
    if (this.stopped || !isRateMemoryClass(fieldClass) || this.modeOf(fieldClass) !== 'LOG_ONLY') return false;
    const windowMs = DEFAULTS[fieldClass].windowSeconds * 1000;
    const windowStartMs = Math.floor((this.clock() + this.view!.clockOffsetMs) / windowMs) * windowMs;
    const bucketClass = countOnly ? `${fieldClass}:count` : fieldClass;
    const dims: Array<[RateDimension, string | undefined]> = [['principal', identity.principal], ['key', identity.key], ['ip', identity.ip]];
    for (const [dim, subject] of dims) {
      if (!subject) continue;
      const aliases = new Map([...keys].map(([id, key]) => [id, rateAlias(id, key, bucketClass, dim, subject)] as const));
      this.add({ fieldClass, bucketClass, dim, aliases, windowStartMs, units });
    }
    return true;
  }

  private add(c: PendingCount): void {
    const k = countKey(c);
    const held = this.pending.get(k);
    if (held) { held.units += c.units; return; }
    if (this.pending.size >= this.settings.maxEntries) { this.droppedSinceReport += c.units; this.droppedTotal += c.units; return; }
    this.pending.set(k, { ...c });
  }

  /** Resolves once what memory held for `fieldClass` when it turned ENFORCING has been written (or that write failed). */
  async settled(fieldClass: FieldClass): Promise<void> {
    const t = this.transitions.get(fieldClass);
    if (t) await t.catch(() => undefined);
  }

  /**
   * One interval: read the policy, then write what memory holds. Never two at once. Returns how many counts were written; throws
   * the first failure after keeping its counts, so the pass is reported as failed (the next interval runs regardless).
   */
  tick(): Promise<number> {
    if (this.ticking) return this.ticking;
    this.ticking = this.runTick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async runTick(): Promise<number> {
    let failure: unknown = null;
    let view: RatePolicyView | null | undefined;
    try { view = await this.store.readPolicies(); }
    catch (error) { failure = error; view = undefined; }
    // A configuration error: no class is counted here until a read succeeds, so the exact path decides (and refuses, as today).
    if (view === undefined) this.view = null;
    // null: the store cannot be reached. Keep the last mode: a fail-open class is served whatever its mode.
    else if (view !== null) this.view = view;
    let written = 0;
    // A class not LOG_ONLY now: its exact calls wait for this write of what memory holds for it.
    const turned = RATE_MEMORY_CLASSES.filter(c => this.modeOf(c) !== 'LOG_ONLY' && [...this.pending.values()].some(p => p.fieldClass === c));
    const flush = this.flushPending();
    for (const c of turned) this.transitions.set(c, flush.then(() => undefined));
    try { written = await flush; }
    catch (error) { failure ??= error; }
    finally { for (const c of turned) if (this.transitions.get(c)) this.transitions.delete(c); }
    this.reportDropped();
    if (failure !== null) throw failure;
    return written;
  }

  /** Takes what memory holds and writes it in batches; a failed batch and those after it go back into memory. */
  private async flushPending(): Promise<number> {
    if (this.pending.size === 0) return 0;
    const all = [...this.pending.values()];
    this.pending = new Map();
    let written = 0;
    for (let i = 0; i < all.length; i += this.settings.batchSize) {
      const batch = all.slice(i, i + this.settings.batchSize);
      try {
        await this.store.write(batch, this.view?.policies ?? null);
        written += batch.length;
      } catch (error) {
        for (const c of all.slice(i)) this.add(c);
        throw error;
      }
    }
    return written;
  }

  private reportDropped(): void {
    if (this.droppedSinceReport === 0n) return;
    // Privacy-bounded: a number only, never a subject, alias or class.
    console.warn('rate-limit-memory-dropped', { dropped: this.droppedSinceReport.toString(), maxEntries: this.settings.maxEntries });
    this.droppedSinceReport = 0n;
  }

  /**
   * Stops counting (every later call is counted exactly), waits for a running interval, then writes what memory holds.
   *
   * With `budgetMs` (#9709) the whole stop has that much time: batches are written while time is left, a write still running
   * when it ends is not waited for, and the counts not written are dropped on purpose and reported (`rate-limit-memory-stop-dropped`,
   * numbers only) so the shutdown ends on time. `dropped` also holds a batch whose write was still running (it may yet land), so it
   * is an upper bound. Without `budgetMs` the stop writes everything, however long it takes, and throws on a failed batch.
   *
   * The line's fields: `counts` and `units` are what was dropped; `inFlight` is true when a write (or an interval's flush) was still
   * running when the budget ended; `failed` is true when a batch was rejected inside the budget and those counts were lost with the
   * process. A flush the interval had already started and that hangs on a lock before the stop gets no timeout (a statement already
   * running cannot be given one afterwards): the stop waits for it only within the budget and the process ends at the drain's hard
   * deadline, and the line then reads `counts: 0, inFlight: true` (#9750 item 2).
   */
  async stop(options: { budgetMs?: number } = {}): Promise<RateMemoryStopResult> {
    this.stopped = true;
    const budgetMs = options.budgetMs;
    if (budgetMs === undefined) {
      await this.ticking?.catch(() => undefined);
      try { return { written: await this.flushPending(), dropped: 0, droppedUnits: 0n }; }
      finally { this.reportDropped(); }
    }
    const deadline = Date.now() + Math.max(0, budgetMs);
    const left = () => deadline - Date.now();
    let inFlight = false;
    let failed = false;
    let result: RateMemoryStopResult = { written: 0, dropped: 0, droppedUnits: 0n };
    try {
      if (this.ticking && !(await within(this.ticking, left()).catch(() => true))) inFlight = true; // an interval that failed is over, not running
      const flushed = await this.flushPendingWithin(left);
      result = { written: flushed.written, dropped: flushed.cut.length, droppedUnits: flushed.cut.reduce((n, c) => n + c.units, 0n) };
      inFlight ||= flushed.unfinished;
      return result;
    } catch (error) {
      // A batch failed inside the budget: it and the ones after it were put back, and the process is ending, so they are lost: say so.
      failed = true;
      const held = [...this.pending.values()];
      result = { written: 0, dropped: held.length, droppedUnits: held.reduce((n, c) => n + c.units, 0n) };
      throw error;
    } finally {
      this.reportDropped();
      if (result.dropped > 0 || inFlight) {
        // Privacy-bounded: numbers and flags, never a subject, alias or class.
        console.warn('rate-limit-memory-stop-dropped', { counts: String(result.dropped), units: result.droppedUnits.toString(), budgetMs, inFlight, failed });
      }
    }
  }

  /** The stop's write: batches while `left()` says there is time; what is not written is returned, never put back. */
  private async flushPendingWithin(left: () => number): Promise<{ written: number; cut: PendingCount[]; unfinished: boolean }> {
    if (this.pending.size === 0) return { written: 0, cut: [], unfinished: false };
    const all = [...this.pending.values()];
    this.pending = new Map();
    let written = 0;
    for (let i = 0; i < all.length; i += this.settings.batchSize) {
      const batch = all.slice(i, i + this.settings.batchSize);
      if (left() <= 0) return { written, cut: all.slice(i), unfinished: false };
      try {
        const write = this.store.write(batch, this.view?.policies ?? null, { timeoutMs: Math.max(1, left()) });
        if (!(await within(write, left()))) return { written, cut: all.slice(i), unfinished: true };
        written += batch.length;
      } catch (error) {
        for (const c of all.slice(i)) this.add(c);
        throw error;
      }
    }
    return { written, cut: [], unfinished: false };
  }
}

/**
 * True when `p` settled within `ms`; false when the time ran out first (`p` goes on, and a later rejection of it is not unhandled).
 * With no time left it is true for a `p` that had already settled, so `p` is the write itself: a promise derived from it
 * (`write.then(...)`) settles a tick after the write and would read as unfinished (#9750 item 3). A settled rejection rejects here too.
 */
export function within<T>(p: Promise<T>, ms: number): Promise<boolean> {
  p.catch(() => undefined);
  // No time left: still say true for a `p` that had already settled (its handler runs before this microtask), so a finished write is not reported as running.
  if (ms <= 0) {
    let outcome: { error?: unknown; failed: boolean } | null = null;
    p.then(() => { outcome = { failed: false }; }, error => { outcome = { error, failed: true }; });
    return Promise.resolve().then(() => { if (outcome === null) return false; if ((outcome as { failed: boolean }).failed) throw (outcome as { error: unknown }).error; return true; });
  }
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), ms);
    p.then(() => { clearTimeout(timer); resolve(true); }, e => { clearTimeout(timer); reject(e); });
  });
}
