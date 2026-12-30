/**
 * `Query.serverInfo`: what this server is (its version and its canonical base URL), for any caller, with no
 * credential.
 *
 * The answer is a fact of the whole server (`../../../mcp/deploymentInfo.ts` holds the server version), so the field's
 * resolver lives in the composition. Until #6153 slice 15 (hadron-server#6879) it sat among `platform`'s App queries,
 * which made `platform` import the composition. The field keeps its type and its place in the SDL.
 */
import { buildCommit, getDeploymentInfo, mayReadBuildCommit } from '../../../mcp/deploymentInfo.js';
import { CEREMONY_NEXT_PAGES } from '../../../../modules/auth/api/freshSignInRoutes.js';
import { providerCallbackChecks } from '../../../../modules/auth/lib/providerCallbackOrigins.js';
import { signInPages } from '../../../../modules/auth/api/signInLinkRoutes.js';
import { serverInfoFieldPresence } from '../../../../modules/auth/lib/signing/surface.js';
import type { Context } from '../../../../modules/core/api/graphql/schema/resolvers.helpers.js';

export const serverInfoQueries = {
  serverInfo: async (_: unknown, __: unknown, ctx: Context) => {
    // #5961: the build commit for a signed-in caller (a person or a key) only; anonymous reads null.
    const deployment = getDeploymentInfo();
    const signedIn = mayReadBuildCommit(ctx);
    // #9450: a provider callback override on another origin than BASE_URL: the provider and a boolean, for a signed-in caller only (null anonymous).
    const info = { ...deployment, commit: signedIn ? buildCommit() : null, signInPages: signInPages(deployment.baseUrl), providerCallbacks: signedIn ? providerCallbackChecks() : null };
    // #4051: on-only, like passkeyRegistration (the field is removed from the schema while off). One origin: this same
    // response's baseUrl, never the request's Host; the path is the revoke page's own constant.
    return serverInfoFieldPresence().passkeyRevokeUrl
      ? { ...info, passkeyRevokeUrl: `${info.baseUrl}${CEREMONY_NEXT_PAGES.revoke}` }
      : info;
  },
};
