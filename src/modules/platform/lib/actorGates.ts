/**
 * What `platform` answers for `core`'s `actorGates` slot (hadron-internal#195): whether a caller may read the worker or the session
 * a projection names. The worker's profile read is the rule of cor:dmo:050:11 and the session read is cor:acl:090:02; both are
 * `platform`'s, so `core` asks here and shows the name or the id only on a yes.
 *
 * Imports only types at load and loads what it uses when it is asked, so the test setup can register it without evaluating the
 * resolver modules before a test's `vi.mock` applies (see `platform/test/fill.ts`).
 */
import type { ActorGates } from '../../core/needs.js';

export const platformActorGates: ActorGates = {
  async workerReadable(ctx, app) {
    const [{ requireWorkerProfileAccess }, { isAppGateRefusal }] = await Promise.all([
      import('../api/graphql/schema/resolvers.worker.js'),
      import('./auth/workerRead.js'),
    ]);
    try {
      await requireWorkerProfileAccess(ctx, app);
      return true;
    } catch (e) {
      // The profile gate's own FORBIDDEN or the participant gate's not-found is a no; anything else is an error and propagates.
      if (isAppGateRefusal(e)) return false;
      throw e;
    }
  },
  async sessionReadable(ctx, sessionId) {
    return (await import('./sessionSuperseded.js')).canReadSession(ctx, sessionId);
  },
};
