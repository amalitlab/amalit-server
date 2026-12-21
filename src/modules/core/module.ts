/**
 * core's manifest (hadron-server#6896, slice 32 of #6864; decision D7): what core contributes to a server beyond its
 * schema, which the composition still composes by name. The composition reads it from its list of modules
 * (src/composition/modules.ts); `src/composition/test/coreThroughManifest6896.test.ts` holds that it reaches core's
 * jobs, routes and fills only through here.
 *
 * core has no endpoint of its own, so it carries no `graphql` part. Its MCP tools move here with slice 36 (#7499): the
 * groups below are the ones moved so far; its node and memory tools are still in `src/composition/mcp/server.ts`.
 */
import type { Express } from 'express';
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { db } from '../../shared/integrations/db/client.js';
import { mountPublicAssetRoutes } from './api/assetPublic.js';
import { mountSigningCeremonyRoutes } from './api/signingCeremonyRoutes.js';
import { fillCore } from './fill.js';
import { coreJobs } from './jobs/coreJobs.js';
import { coreMcpTools } from './mcp/coreTools.js';

export { fillCore } from './fill.js';

export const coreModule = defineModule({
  name: 'core',
  jobs: coreJobs,
  routes: {
    // #1632 S2b-2 (cor:dmo:130:08): the signing ceremony page; mounted only when the signing switch is on (#1895).
    signingCeremony: (app: Express) => mountSigningCeremonyRoutes(app),
    // Unauthenticated asset hotlinks (GET /assets/:id). Deliberately public and deliberately temporary — see the
    // header of `api/assetPublic.ts` before touching or extending it.
    publicAssets: (app: Express) => mountPublicAssetRoutes(app, db),
  },
  mcpTools: coreMcpTools,
  fill: fillCore,
});
