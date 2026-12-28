/**
 * auth's manifest (hadron-server#6153, slice Y; decision D7): what auth contributes to a server: its part of the API,
 * its background jobs and its HTTP mounts (#6899). The composition reads it from its list of modules
 * (src/composition/modules.ts); `src/composition/test/authThroughManifest6899.test.ts` holds that it reaches auth's
 * jobs and routes only through here, and that the routes keep their order.
 */
import type { Express } from 'express';
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { db } from '../../shared/integrations/db/client.js';
import { authResolvers } from './api/graphql/schema/resolvers.js';
import { authTypeDefs } from './api/graphql/schema/typeDefs.js';
import { mountActConfirmationRoutes } from './api/actConfirmationRoutes.js';
import { emailSendLimitsOf } from './api/emailSendLimits.js';
import { mountEmailSignInRoutes } from './api/emailSignInRoutes.js';
import { mountFreshSignInRoutes } from './api/freshSignInRoutes.js';
import { mountPasskeyCeremonyRoutes } from './api/passkeyCeremonyRoutes.js';
import { mountPasskeySignInRoutes } from './api/passkeySignInRoutes.js';
import { mountProviderSignInRoutes } from './api/providerSignInRoutes.js';
import { mountSessionRoutes } from './api/sessionRoutes.js';
import { mountSignInLinkRoutes } from './api/signInLinkRoutes.js';
import { mountDevLoginRoutes } from './auth/devLogin.js';
import { mountOAuthRoutes } from './auth/oauth.js';
import { authJobs } from './jobs/authJobs.js';

export const authModule = defineModule({
  name: 'auth',
  graphql: { version: 'v1', typeDefs: authTypeDefs, resolvers: authResolvers },
  jobs: authJobs,
  // In the order the server mounts them. All of them need the JSON body parser and the cookie parser before them.
  routes: {
    // Sign-in with GitHub, Google and Apple: start and callback.
    providerSignIn: (app: Express) => mountProviderSignInRoutes(app),
    // The OAuth 2.1 authorization server (spec 025 Phase 2): the RFC 9728 and RFC 8414 metadata, /oauth/register,
    // /oauth/authorize and /oauth/token. The AS metadata must keep naming /oauth/register: Claude Desktop silently
    // gives up when registration_endpoint is absent (EF-001).
    oauth: (app: Express) => mountOAuthRoutes(app, emailSendLimitsOf(app)),
    // Sign-in by an emailed link.
    emailSignIn: (app: Express) => mountEmailSignInRoutes(app, emailSendLimitsOf(app)),
    // #792 — dev-only login (triple-gated: DEV_LOGIN_ENABLED + non-production NODE_ENV + localhost Host; otherwise
    // indistinguishable from a 404).
    devLogin: (app: Express) => mountDevLoginRoutes(app, db),
    passkeyCeremony: (app: Express) => mountPasskeyCeremonyRoutes(app),
    // #6560: the passkey confirmation page for API-key minting, account deletion and OWNER grants.
    actConfirmation: (app: Express) => mountActConfirmationRoutes(app),
    passkeySignIn: (app: Express) => mountPasskeySignInRoutes(app),
    // With it, the pages that connect and remove a provider sign-in (amalit-server#9061), which its fresh sign-in gates.
    freshSignIn: (app: Express) => {
      mountFreshSignInRoutes(app, emailSendLimitsOf(app));
      mountSignInLinkRoutes(app);
    },
    // The portal's code exchange and the signed-in person's profile.
    session: (app: Express) => mountSessionRoutes(app),
  },
});
