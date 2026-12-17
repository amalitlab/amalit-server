/**
 * What a session start and a worker write ask of the module above, through `platform`'s slots (`../needs.ts`, "The
 * six slots of `team`"; hadron-server#6883).
 *
 * Each call here has the name and the arguments of the function that answers it, so the resolvers call it exactly as
 * they called `team`'s function before the slot: the same client, the same place in the transaction, the same lock
 * order. A call asks its slot each time; nothing is kept between calls.
 *
 * `workerTerminalView` answers at once in `team`; here it answers with a promise, because the slot does. The members
 * with no call here are read from the slot's record where they are used, and called there as they are in `team`:
 * `sameHold` of `launchGrants` (a comparison that answered with a promise would read as "true" wherever its `await`
 * was forgotten), and the two views of a reasons list and the four refusal classes of `generatedTickers`.
 */
import { platformNeeds } from '../needs.js';
import type {
  GeneratedTickersNeed, LaunchGrantsNeed, RoleRepoAffinityNeed, StopSignalsNeed, WorkerResetsNeed, WorkerTerminalNeed,
} from '../needs.js';

const stopSignals = () => platformNeeds.use('stopSignals')();
const launchGrants = () => platformNeeds.use('launchGrants')();
const generatedTickers = () => platformNeeds.use('generatedTickers')();

export const lockStopFence: StopSignalsNeed['lockStopFence'] = async (tx, appId, mode) =>
  (await stopSignals()).lockStopFence(tx, appId, mode);
export const appStopSignalLive: StopSignalsNeed['appStopSignalLive'] = async (db, appId) =>
  (await stopSignals()).appStopSignalLive(db, appId);
export const reconcileStopCoverage: StopSignalsNeed['reconcileStopCoverage'] = async (tx, appId, now) =>
  (await stopSignals()).reconcileStopCoverage(tx, appId, now);

export const isWorkerResetting: WorkerResetsNeed['isWorkerResetting'] = async (db, workerId, appId, now) =>
  (await platformNeeds.use('workerResets')()).isWorkerResetting(db, workerId, appId, now);

export const loadLiveGrant: LaunchGrantsNeed['loadLiveGrant'] = async (db, raw, now) =>
  (await launchGrants()).loadLiveGrant(db, raw, now);
export const consumeGrant: LaunchGrantsNeed['consumeGrant'] = async (tx, grantId, sessionId, now) =>
  (await launchGrants()).consumeGrant(tx, grantId, sessionId, now);
export const failOperation: LaunchGrantsNeed['failOperation'] = async (tx, operationId, now, reason) =>
  (await launchGrants()).failOperation(tx, operationId, now, reason);

export const lockAppTickers: GeneratedTickersNeed['lockAppTickers'] = async (tx, appId) =>
  (await generatedTickers()).lockAppTickers(tx, appId);
export const lockAgentTemplates: GeneratedTickersNeed['lockAgentTemplates'] = async (tx, agentId, mode) =>
  (await generatedTickers()).lockAgentTemplates(tx, agentId, mode);
export const planGeneratedTickers: GeneratedTickersNeed['planGeneratedTickers'] = async (tx, args) =>
  (await generatedTickers()).planGeneratedTickers(tx, args);
export const instantiateAgentTickerTemplates: GeneratedTickersNeed['instantiateAgentTickerTemplates'] = async (tx, args) =>
  (await generatedTickers()).instantiateAgentTickerTemplates(tx, args);
export const endGeneratedTickersForWorker: GeneratedTickersNeed['endGeneratedTickersForWorker'] = async (tx, args) =>
  (await generatedTickers()).endGeneratedTickersForWorker(tx, args);

export const loadAppRepoAffinity: RoleRepoAffinityNeed['loadAppRepoAffinity'] = async (ctx, appId, opts) =>
  (await platformNeeds.use('roleRepoAffinity')()).loadAppRepoAffinity(ctx, appId, opts);

export const workerTerminalView = async (...args: Parameters<WorkerTerminalNeed['workerTerminalView']>): Promise<unknown> =>
  (await platformNeeds.use('workerTerminal')()).workerTerminalView(...args);
