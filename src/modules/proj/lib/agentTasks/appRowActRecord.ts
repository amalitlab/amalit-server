/**
 * #6153 (S7): `proj`'s member of the record `core` asks about an `app` row's App for its asset link switch
 * (`core/needs.ts`, "Who is acting on an `app` row", `recordAct`): the record of an instructed act is this module's team
 * event, written in `core`'s transaction (the owner's "Q3: A"). The composition joins it with `platform`'s part
 * (`src/composition/appRowActs.ts`).
 *
 * The body is `appendCredentialInstructionEvent` (`events.ts`), unchanged: one `app.credential-act` event, ids only, for
 * an instructed worker, and nothing for a person. It is loaded when first asked (this file imports only types at load),
 * so a test's `vi.mock` of `events.ts` still applies.
 */
import type { AppRowActs } from '../../../core/needs.js';

const events = () => import('../../../platform/lib/agentTasks/events.js');

export const recordInstructedAppRowAct: AppRowActs['recordAct'] = async ({ tx, appId, admission, act }) =>
  (await events()).appendCredentialInstructionEvent(tx, { appId, admission, act });
