/**
 * The wait for usage writes in flight (#1189; moved here by #6153 slice 09, hadron-server#6873).
 *
 * A usage row is written off the request path and never awaited, by `analytics`' recorder and by the few rows
 * `platform` and the composition write themselves. A test boundary must still be able to wait for them before it
 * deletes fixtures (a usage insert that outlives its test deadlocks with the deletes). So every such writer
 * registers its write here, per database client, and the boundary drains the client.
 *
 * It was in `analytics/lib/usageRecorder.ts`, which made `platform` import `analytics`. It knows nothing of nodes or
 * of any module: it is keyed by the client object and imports nothing, so it sits in `shared`, where every writer
 * reaches the same one map. `analytics/lib/usageRecorder.ts` exports both functions under their names for its own
 * callers. Moved unchanged.
 */

// Recording remains off the request path, but fixture/file boundaries can
// wait for its complete lifetime, including activity checks and every chunk.
const pendingUsageWrites = new WeakMap<object, Set<Promise<void>>>();

/**
 * Wait for this client's outstanding operation-usage writes (#1189).
 * Call only at a quiescent boundary; this does not stop future producers.
 * Failures retain the recorder's swallow-and-continue contract.
 */
export async function drainNodeUsage(db: object, opts: { timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const pending = pendingUsageWrites.get(db);
    if (!pending?.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([...pending]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(
            `Timed out draining asynchronous usage-event writes after ${timeoutMs}ms (${pending.size} pending). Fixture deletion has not started.`,
          )), Math.max(0, deadline - Date.now()));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/** Track any fire-and-forget usage writer, swallowing failure off the request path. */
export function trackUsageWrite(db: object, write: PromiseLike<unknown>): void {
  const settled = Promise.resolve(write).then(() => {}, () => {});
  let pending = pendingUsageWrites.get(db);
  if (!pending) pendingUsageWrites.set(db, (pending = new Set()));
  pending.add(settled);
  void settled.then(() => {
    pending.delete(settled);
    if (pending.size === 0) pendingUsageWrites.delete(db);
  });
}
