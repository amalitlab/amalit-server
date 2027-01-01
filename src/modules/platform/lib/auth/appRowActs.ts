/**
 * #6153 (S7): `platform`'s part of the record `core` asks about an `app` row's App for its asset link switch
 * (`core/needs.ts`, "Who is acting on an `app` row"): who acts, and the locks that answer rests on. The record of an
 * instructed act is `proj`'s (its team event), so `platform` does not provide it: the composition joins this part with
 * `proj`'s member into the one record (`src/composition/appRowActs.ts`), because `platform` may not import `proj`.
 *
 * The bodies are `platform`'s existing functions, unchanged, each loaded when its member is first asked (this file
 * imports only types at load), so a member does exactly what the direct call did, with the client `core` hands over, and
 * a test's `vi.mock` of a module a body uses still applies when the body is loaded.
 */
import type { AppRowActs } from '../../../core/needs.js';

const instruction = () => import('../../api/graphql/schema/resolvers.instruction.js');
const keyManagement = () => import('../../api/graphql/schema/appKeyManagement.js');
const workerLock = () => import('../agentTasks/workerLock.js');

/** The App door's own refusal inside the shared admission: it becomes "nobody acts", never an error. */
class AppLinkRefused extends Error {}

export type PlatformAppRowActs = Omit<AppRowActs, 'recordAct'>;

export const platformAppRowActs: PlatformAppRowActs = {
  // #3307's one shared check: the App's manager predicate (`managesApp`) decides, on the holder for an instructed worker.
  admit: async ({ ctx, app, instruction: claim, expected }) => {
    const { admitAppManagement } = await instruction();
    try {
      return await admitAppManagement(ctx, app, () => new AppLinkRefused(), claim, expected);
    } catch (e) {
      if (e instanceof AppLinkRefused) return null;
      throw e;
    }
  },
  // The caller's App member row and the App organization's member row, `FOR SHARE`.
  lockDecidingRows: async ({ tx, ctx, app }) => (await keyManagement()).lockAppKeyManagerMemberships(tx, ctx, app),
  // The worker's assignment lock (`agentTasks/workerLock.ts`).
  lockInstructedActor: async ({ tx, admission }) => (await workerLock()).lockWorkersForAssignment(tx, [admission.workerId]),
  // The worker's row `FOR UPDATE`, the session's `FOR SHARE`.
  lockInstructedActorRows: async ({ tx, admission, sessionId }) =>
    (await instruction()).lockInstructedActRows(tx, [admission.workerId], sessionId),
};
