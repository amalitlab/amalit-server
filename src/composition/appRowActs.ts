/**
 * #6153 (S7): the record a full server provides for `core`'s slot `appRowActs` (`core/needs.ts`, "Who is acting on an
 * `app` row"), joined here because its members are two modules': `platform` answers who acts and takes the locks that
 * answer rests on (`platform/lib/auth/appRowActs.ts`), and `proj` writes the record of an instructed act, its team event
 * (`proj/lib/agentTasks/appRowActRecord.ts`). `platform` may not import `proj`, so neither provides the whole record; the
 * composition, which is above both, does, under the name `platform+proj`. Both parts import only types at load and load
 * their bodies on the call, so the test setup registers this same record (`test/registerHooks.ts`).
 */
import type { AppRowActs } from '../modules/core/needs.js';
import { platformAppRowActs } from '../modules/platform/lib/auth/appRowActs.js';
import { recordInstructedAppRowAct } from '../modules/proj/lib/agentTasks/appRowActRecord.js';

/** The provider name the composition and the test setup give the record. */
export const APP_ROW_ACTS_PROVIDER = 'platform+proj';

export const FULL_APP_ROW_ACTS: AppRowActs = Object.freeze({
  admit: platformAppRowActs.admit,
  lockDecidingRows: platformAppRowActs.lockDecidingRows,
  lockInstructedActor: platformAppRowActs.lockInstructedActor,
  lockInstructedActorRows: platformAppRowActs.lockInstructedActorRows,
  recordAct: recordInstructedAppRowAct,
});

/** The slot's filler in a full server. */
export const fullAppRowActs = (): AppRowActs => FULL_APP_ROW_ACTS;
