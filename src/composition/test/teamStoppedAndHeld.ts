/**
 * `team`'s answers about stopped and held workers, loaded on the call: the one spelling of the nine members that the
 * test setup (`registerHooks.ts`) and the setup pin (`projNeedsSetup6153.test.ts`) share, hadron-server#7386. Each file
 * is imported inside the function, so loading this one loads none of `team` and a test that mocks one of `team`'s files
 * gets its mock. The composition (`../hooks.ts`) spells the members itself, from static imports; the pin compares the two.
 * The pin's first test therefore compares the setup with this loader, which the setup itself uses: it cannot catch a
 * wrong member here. Only the pin's comparison with the composition's own spelling, and with `team`'s files, guards that.
 *
 * `exemptPending` is a copy, as in the composition: `proj` is not handed `team`'s own set to change.
 */
import type { StoppedAndHeld } from '../../modules/proj/needs.js';

export async function loadTeamStoppedAndHeld(): Promise<StoppedAndHeld> {
  const state = await import('../../modules/team/lib/stopSignals/state.js');
  const hosts = await import('../../modules/team/lib/agentTasks/hosts.js');
  const hostDelivery = await import('../../modules/team/lib/agentTasks/hostDelivery.js');
  const sessionEnd = await import('../../modules/team/lib/hostOperations/sessionEnd.js');
  const checkPending = await import('../../modules/team/lib/tickers/checkPending.js');
  const darkWorker = await import('../../modules/team/lib/agentTasks/darkWorker.js');
  return Object.freeze<StoppedAndHeld>({
    lockStopFence: state.lockStopFence, coveringSignals: state.coveringSignals, timeStoppedWorkers: state.timeStoppedWorkers,
    liveSql: state.liveSql, pendingSessionEndSql: sessionEnd.PENDING_SESSION_END_SQL, heldWorkerSql: hostDelivery.heldWorkerSql,
    loadLaunchable: hosts.loadLaunchable, loadPendingReasons: checkPending.loadPendingReasons, exemptPending: new Set(darkWorker.EXEMPT_PENDING),
  });
}
