/**
 * Fire-and-forget work a request starts AFTER its commit (a first teardown attempt on a capability tool, #4847/#6917): the
 * request answers without waiting, and the work runs on the shared database client. Every such promise is registered here,
 * so a caller that is about to change that client under it (a test that disconnects and reconnects the client, as
 * `withScans` does) can first wait for the work to settle. Lives in `shared` so a lower module's test can wait for work an
 * upper module started, without importing it (#6917: an erasure in `auth` starts `platform`'s teardown attempt).
 */
const inFlight = new Set<Promise<unknown>>();

/** Register one piece of background work; it leaves the set when it settles. Returns the same promise. */
export function trackBackgroundWork<T>(work: Promise<T>): Promise<T> {
  inFlight.add(work);
  void work.finally(() => { inFlight.delete(work); }).catch(() => {});
  return work;
}

/**
 * Resolves once every registered piece of work has settled, including work registered while waiting. Never rejects.
 * For a test (or a caller about to swap the client): it is NOT a shutdown drain, and the server does not call it on exit.
 */
export async function backgroundWorkSettled(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}
