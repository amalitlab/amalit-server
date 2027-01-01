/**
 * `platform`'s answer to `core`'s slot `installTarget` (#6153; `core/needs.ts`, "Where a write that names an App's
 * install memory runs"): a write into an App's install memory, run by `withInstallMemory`
 * (`../api/graphql/schema/installMemory.ts`, #2044) with its gates, its authority and the creation on the first
 * customisation.
 *
 * The record imports only types at load and loads `installMemory.ts` when it is asked, so the composition and the test
 * setup can both provide this one record without loading `platform`'s GraphQL helpers, and a test's `vi.mock` of
 * anything those import still applies. Its member is the function of the same name there, with nothing added.
 */
import type { InstallTargetWrites } from '../../core/needs.js';

const body = () => import('../api/graphql/schema/installMemory.js');

export const appInstallTargetWrites: InstallTargetWrites = {
  withInstallMemory: async (ctx, target, work, options) => (await body()).withInstallMemory(ctx, target, work, options),
};
