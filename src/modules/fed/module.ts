/**
 * fed's manifest (amalit-server#8921): what `fed` contributes to a server. Its part of the API is the two fields that take an account to
 * another server (amalit-server#8931, S7), served at /fed/v1/graphql and as one part of /graphql. Its HTTP mounts are the registry's
 * push (amalit-server#8929, `POST /fed/push`) and the page that accepts a link (amalit-server#8932, `/auth/link`).
 */
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { fedResolvers } from './api/graphql/schema/resolvers.js';
import { fedTypeDefs } from './api/graphql/schema/typeDefs.js';
import { mountLinkRoutes } from './api/linkRoutes.js';
import { mountPushRoutes } from './api/pushRoutes.js';
import { fillFedSlots } from './fill.js';
import { fedJobs } from './jobs/fedJobs.js';

export { fillFedSlots } from './fill.js';

export const fedModule = defineModule({
  name: 'fed',
  graphql: { version: 'v1', typeDefs: fedTypeDefs, resolvers: fedResolvers },
  jobs: fedJobs,
  routes: { push: mountPushRoutes, link: mountLinkRoutes },
  fill: fillFedSlots,
});
