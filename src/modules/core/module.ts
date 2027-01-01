/**
 * core's manifest (hadron-server#6896, slice 32 of #6864; decision D7): what core contributes to a server beyond its
 * schema, which the composition still composes by name. The composition reads it from its list of modules
 * (src/composition/modules.ts); `src/composition/test/coreThroughManifest6896.test.ts` holds that it reaches core's
 * jobs, routes and fills only through here.
 *
 * Its `graphql` part is its own endpoint, /core/v1/graphql (#6898, pull request 3; decision D-2026-12-05-006): core's part
 * of the schema with its resolvers. The endpoint also serves the types of auth that the part names, with auth's field
 * resolvers and none of auth's queries or mutations (#6898: the lower modules' types its part names, never their roots; `moduleSchema.ts`). Its MCP tools move
 * here with slice 36 (#7499): the groups below are the ones moved so far; its node and memory tools are still in
 * `src/composition/mcp/server.ts`.
 */
import type { Express } from 'express';
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { db } from '../../shared/integrations/db/client.js';
import { mountPublicAssetRoutes } from './api/assetPublic.js';
import { mountGraphViewRoute } from './api/graphViewRoute.js';
import { mountSigningCeremonyRoutes } from './api/signingCeremonyRoutes.js';
import { coreResolvers } from './api/graphql/schema/resolvers.js';
import { coreTypeDefs } from './api/graphql/schema/typeDefs.js';
import { fillCore } from './fill.js';
import { coreJobs } from './jobs/coreJobs.js';
import { coreMcpTools } from './mcp/coreTools.js';

export { fillCore } from './fill.js';

export const coreModule = defineModule({
  name: 'core',
  graphql: { version: 'v1', typeDefs: coreTypeDefs, resolvers: coreResolvers },
  jobs: coreJobs,
  routes: {
    // #1632 S2b-2 (cor:dmo:130:08): the signing ceremony page; mounted only when the signing switch is on (#1895).
    signingCeremony: (app: Express) => mountSigningCeremonyRoutes(app),
    // Unauthenticated asset hotlinks (GET /assets/:id). Deliberately public and deliberately temporary — see the
    // header of `api/assetPublic.ts` before touching or extending it.
    publicAssets: (app: Express) => mountPublicAssetRoutes(app, db),
    // amalit-server#8912: the bounded graph route; answers only while GRAPH_VIEW_ROUTE_ENABLED is true.
    graphView: (app: Express) => mountGraphViewRoute(app, db),
  },
  mcpTools: coreMcpTools,
  fill: fillCore,
});
