/**
 * hadron-server#6899 (pull request 4; slice 35 of #6864): a server made of `auth` and `core` alone. It starts on an empty
 * database; a person signs in to it (OAuth, an email code, a user API key) and creates, reads and searches memories at
 * `core`'s own endpoint. It has no Apps, Agents, workers, chats or tasks. Decisions D-2026-12-05-004 (one build, one
 * database), -005 (the record of installed modules; a host refuses a database that records a module it lacks) and -006 (one
 * endpoint per module, and a published list of them); QOX A (one shared schema: the tables of the modules above stay, empty).
 *
 * It is built from the same parts as the full server (`../server.ts`): the request frame, the GraphQL endpoint and the fault
 * tail of `../frame/`, `auth`'s and `core`'s routes and jobs through their manifests, the same start checks, the same query
 * bounds. So the refusals and the concealed errors are the same on both (cor:api:260:01). What it leaves out is what belongs
 * to a module it does not have:
 *
 * - **No `/graphql`** (QUA, answered A by Holger, 2026-12-21): only the module endpoints, `/auth/v1/graphql` and
 *   `/core/v1/graphql`; `GET /modules` lists those two. `core`'s endpoint serves the types of `auth` it names, with their
 *   field rules, not their queries or mutations (QTT, answered A; built in #7860).
 * - **`/mcp` with `core`'s tools only** (pull request 5, `./mcp.ts`): served as the full server serves it with
 *   `MCP_SERVING_MODE=sessionless`, from the same parts; no tool of a module above `core`.
 * - **No session binding.** Sessions are `platform`'s. A request that names one (`X-Hadron-Session`) is treated as the full
 *   server treats a session that is not the caller's: the binding is refused (`sessionBindingRefused`), which gives less
 *   access and refuses a write (`staleSessionHeaderPlugin`).
 *   The user behind the request is still recorded (`publishUser`), so a node's revision names its editor.
 * - The plugins of `platform`, `proj` and `team` (task warnings, delivery, host keys) and the worker credential surface:
 *   none of what they judge exists here. `billingOnlyPlugin` stays: a BILLING-only principal reaches only the root fields
 *   of `BILLING_ONLY_FIELDS` and nothing else (#5097, hrn:node:hadronmemory.com:specs:cor:api:010:01).
 *
 * The record of installed modules is checked with this server's two names, before the first write and before any route or
 * job: a database that a server with more modules has used is refused, naming them (`auth/lib/installedModules.ts`). That
 * check is what lets the slots above `core` answer "nothing to do" (`./answers.ts`).
 *
 * The registers are filled by `./fill.ts`, which the entry point (`./index.ts`) imports first; this file never imports
 * `../hooks.ts`, `../server.ts` or `../modules.ts` (`src/composition/test/memoryOnlyImports6899.test.ts`).
 */
import express, { type Express, type Request } from 'express';
import type { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { assertRequiredNeedsFilled } from '../../shared/lib/needs.js';
import { assertProductionAddresses } from '../../shared/lib/ownAddresses.js';
import { activeRegistryConfig, assertProductionRegistryConfig } from '../../shared/lib/registryConfig.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';
import { readRenamedHeader } from '../../shared/lib/renamedRequestNames.js';
import { slowRequestMs } from '../../shared/lib/telemetry/requestLine.js';
import { logDetail } from '../../shared/lib/telemetry/jobLine.js';
import { startProcessMinuteLine } from '../../shared/lib/telemetry/processLine.js';
import { startFormerNameLine } from '../../shared/lib/telemetry/formerNameLine.js';
import { getBusClient } from '../../shared/lib/bus/index.js';
import { settleStep, type EmbeddingStopOutcomes } from '../../shared/lib/shutdownSteps.js';
import { authModule } from '../../modules/auth/module.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { assertProductionSigningSecret } from '../../modules/auth/auth/signingSecret.js';
import { applyTrustProxy } from '../../modules/auth/auth/trustedProxies.js';
import { assertRateReadiness, checkRateConfiguration, startServerRateMemoryCounting } from '../../modules/auth/lib/rateLimit/index.js';
import { recordInstalledModules } from '../../modules/auth/lib/installedModules.js';
import { loadOwnerDefaultLimits } from '../../modules/auth/lib/ownerLimits/defaults.js';
import { impersonationReadOnlyPlugin } from '../../modules/auth/api/graphql/impersonationReadOnlyPlugin.js';
import { readOnlyKeyPlugin } from '../../modules/auth/api/graphql/readOnlyKeyPlugin.js';
import { staleSessionHeaderPlugin } from '../../modules/auth/api/graphql/staleSessionHeaderPlugin.js';
import { signedOutRefDoorsPlugin } from '../../modules/auth/api/graphql/signedOutRefDoorsPlugin.js';
import { billingOnlyPlugin } from '../../modules/auth/api/graphql/billingOnlyPlugin.js';
import { coreModule } from '../../modules/core/module.js';
import { nodeContentMaxBytes } from '../../modules/core/lib/nodeContentLimit.js';
import { stopEmbeddingWorkerOutcome } from '../../modules/core/jobs/embedNodes.js';
import { stopEmbeddingPublisherOutcome } from '../../modules/core/services/embedding/enqueue.js';
import { readGraphqlAdmissionConfig } from '../api/graphql/admission.js';
import { readUrnTextBudget } from '../../shared/lib/urnTextBudget.js';
import { admissionTables, complexityAdmissionPlugin } from '../api/graphql/admissionComplexity.js';
import { memoryPressurePlugin } from '../api/graphql/memoryPressurePlugin.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import { requestTelemetryPlugin } from '../api/graphql/requestTelemetryPlugin.js';
import { moduleEndpoints } from '../api/graphql/schema/moduleEndpointSchema.js';
import { mountHealthRoutes, type ReadinessSource } from '../api/health.js';
import { startModuleJobs } from '../lib/startModuleJobs.js';
import { mountRequestFrame } from '../frame/requestFrame.js';
import { mountGraphqlEndpoint, sentryApolloPlugin, type GraphqlFrame, type GraphqlResolvers, type SessionStep } from '../frame/graphqlEndpoint.js';
import { mountFaultTail } from '../frame/faultTail.js';
import { mountMemoryOnlyMcp } from './mcp.js';

/** The modules of this server, lowest first: the order of `../modules.ts`, which this file does not import. */
export const MEMORY_ONLY_MODULES = [authModule, coreModule] as const;
/** The names this server records in the database and checks the record against (D-2026-12-05-005). */
export const MEMORY_ONLY_MODULE_NAMES: readonly string[] = MEMORY_ONLY_MODULES.map((m) => m.name);

/**
 * The session step of a server with no sessions: a session the request names is never the caller's, so the binding is
 * refused, as the full server refuses an unknown one (`platform/lib/requestSessionBinding.ts`, `bindSession`); the same
 * test of the header (`readRenamedHeader`, its first value, an empty one names nothing). The user behind the request is
 * published for the revision's editor (#2176), as `bindPresentedSession` does. It never throws, so nothing is a refusal of
 * its own.
 */
export const memoryOnlySessionStep: SessionStep = {
  async bind(req: Request, _db: PrismaClient, auth: AuthContext): Promise<void> {
    const header = readRenamedHeader(req, 'session');
    const named = Array.isArray(header) ? header[0] : header;
    if (named) auth.sessionBindingRefused = true;
    publishRequestCaller(auth); // #6909: the user, and the caller a held personal key may be served to
  },
  isRefusal: (_error: unknown): _error is GraphQLError => false,
};

/** Build the Express app of the memory-only server. `readiness` as for `createServer` (#2998). */
export async function createMemoryOnlyServer({ readiness }: { readiness?: ReadinessSource } = {}): Promise<Express> {
  // The start checks of the full server, in its order, those of a module this server lacks left out (`team`'s record keys,
  // `proj`'s event keys): #421, #7110, then every required slot filled (#6153, D2).
  assertProductionSigningSecret();
  assertProductionAddresses();
  // amalit-server#8921: this server has no `fed` and stays an island, and still refuses a half-set configuration.
  assertProductionRegistryConfig();
  if (activeRegistryConfig()) {
    console.warn('registry.config_ignored: the REGISTRY_* settings are set, but the memory-only server has no registry support and runs as an island.');
  }
  assertRequiredNeedsFilled();
  const app = express();
  await applyTrustProxy(app);
  // D-2026-12-05-005: before the first write of the start and before any route or job.
  await recordInstalledModules(db, MEMORY_ONLY_MODULE_NAMES);
  await assertRateReadiness(db);
  // #9622: the busy classes are counted in memory while LOG_ONLY; the stop writes what memory holds after the requests drain.
  const stopRateMemory = await startServerRateMemoryCounting(db);

  mountRequestFrame(app, { modules: MEMORY_ONLY_MODULES });

  // `auth`'s routes and `core`'s ceremony page, in the full server's order; the ceremony pages of `platform` are not here.
  authModule.routes.providerSignIn(app);
  authModule.routes.oauth(app);
  authModule.routes.emailSignIn(app);
  authModule.routes.devLogin(app);
  authModule.routes.passkeyCeremony(app);
  coreModule.routes.signingCeremony(app);
  // amalit-server#8912: the bounded graph route (off by default, GRAPH_VIEW_ROUTE_ENABLED).
  coreModule.routes.graphView(app);
  authModule.routes.actConfirmation(app);
  authModule.routes.passkeySignIn(app);
  authModule.routes.freshSignIn(app);
  authModule.routes.session(app);

  // The same bounds and boot refusals as the full server: hadron-internal#3 L1-L4, #5009, #5019, #7097, #7098.
  const admission = readGraphqlAdmissionConfig();
  const urnTextBudget = readUrnTextBudget(); // hadron-internal#115
  loadOwnerDefaultLimits();
  nodeContentMaxBytes();
  slowRequestMs();
  logDetail();
  console.log(JSON.stringify({
    event: 'graphql.admission.config', mode: admission.complexityMode, maxDepth: admission.maxDepth,
    maxCost: admission.maxCost, listFactor: admission.listFactor, maxQueryBytes: admission.maxQueryBytes,
    maxTokens: admission.maxTokens, maxSelections: admission.maxSelections,
  }));
  const tables = admissionTables(MEMORY_ONLY_MODULES);
  // The full server's plugins of `shared`, `auth`, `core` and the composition, in the full server's order.
  const graphqlFrame: GraphqlFrame = {
    admission,
    urnTextBudget,
    plugins: () => [sentryApolloPlugin, impersonationReadOnlyPlugin, readOnlyKeyPlugin, staleSessionHeaderPlugin, signedOutRefDoorsPlugin, billingOnlyPlugin, requestReadCachesPlugin, complexityAdmissionPlugin(admission, tables), memoryPressurePlugin(), requestTelemetryPlugin],
    sessionStep: memoryOnlySessionStep,
  };
  // QUA A: the module endpoints only, never the whole-schema path.
  for (const { path, typeDefs, resolvers } of moduleEndpoints(MEMORY_ONLY_MODULES)) {
    await mountGraphqlEndpoint(app, path, { typeDefs, resolvers: resolvers as GraphqlResolvers }, graphqlFrame);
  }

  // `/mcp` with `core`'s tools (pull request 5), after the GraphQL endpoints as the full server mounts it.
  mountMemoryOnlyMcp(app, { urnTextBudget });

  // Unauthenticated asset hotlinks (GET /assets/:id), `core`'s mount, as on the full server.
  coreModule.routes.publicAssets(app);
  mountHealthRoutes(app, db, { readiness, checkConfiguration: () => checkRateConfiguration(db) });

  await startModuleJobs('auth', authModule.jobs);
  if (process.env.NODE_ENV !== 'test') { startProcessMinuteLine(); startFormerNameLine(); }
  await startModuleJobs('core', coreModule.jobs);
  if (process.env.NODE_ENV !== 'test' && process.env.NATS_URL) void getBusClient();

  // No responder of a module above: `platform`'s superseded-session refusal cannot occur without sessions.
  mountFaultTail(app);

  app.locals.stopRateMemory = stopRateMemory;
  app.locals.stopEmbeddingWorker = (): Promise<EmbeddingStopOutcomes> => Promise.all([
    settleStep(stopEmbeddingWorkerOutcome(db)), settleStep(stopEmbeddingPublisherOutcome()),
  ]).then(([worker, publisher]) => ({ worker, publisher }));
  return app;
}
