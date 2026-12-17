/**
 * Two things every writer of a usage row shares (#6153, slice 09 of the remainder epic, hadron-server#6873).
 *
 * `analytics` records a use of nodes (`analytics/lib/usageRecorder.ts`, which fills `core`'s slot `nodesUsed`), and
 * `platform` and the composition write a few usage rows of their own (the `recordUsage` mutation, a run's step). All
 * of them stamp the App key by one rule and register their write so that a test boundary can wait for it. Both were
 * `analytics`' until this slice, which made `platform` import `analytics`; they sit here, below every writer, beside
 * `nodesUsed` (`./nodeUse.ts`), and read only the caller as `core` already describes it ({@link NodeUser}).
 *
 * Moved unchanged. `analytics/lib/usageRecorder.ts` exports both under their names for its own callers.
 */
import type { NodeUser } from '../needs.js';

/**
 * #2944 (hrn:node:hadronmemory.com:specs:cor:acl:090:01, ruling 0244 item 3): the App key an event is attributed
 * to. Only a request an App key authenticated carries one: a principal with a user (a person, a user API key, a
 * worker session) or under impersonation carries none, even if a key id is somehow present, so a key filter can
 * never return a person's event. Every usage writer stamps `appKeyId` through this one function.
 */
export function usageAppKeyOf(principal: NodeUser): string | null {
  return principal.appKeyId && !principal.userId && !principal.impersonation ? principal.appKeyId : null;
}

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
