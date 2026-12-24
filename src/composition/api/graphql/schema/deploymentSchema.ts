import { typeDefs } from './typeDefs.js';
import { resolvers } from './resolvers.js';
import { pruneForDeployment } from './moduleEndpointSchema.js';

// #6899 (pull request 4): the pruning and the module endpoints live in `moduleEndpointSchema.ts`, which loads no module's
// resolvers, so a server of `auth` and `core` alone builds its endpoints with the same functions.
export { capabilityFields, moduleDeploymentSchema, moduleEndpoints, pruneForDeployment } from './moduleEndpointSchema.js';

/** #1895: Apollo execution, introspection and SDL discovery share this schema.
 * Remove the feature before validation, rather than inventing an off-state
 * error that differs from an absent field. Deployment switches require restart.
 */
export function deploymentSchema() {
  return pruneForDeployment({ typeDefs, resolvers });
}
