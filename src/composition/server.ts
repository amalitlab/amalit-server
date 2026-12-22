import { isSessionSupersededError, respondSessionSuperseded } from '../modules/platform/lib/sessionSuperseded.js';
import { assertRateReadiness, checkRateConfiguration } from '../modules/auth/lib/rateLimit/index.js';
import { assertEventKeysLocal } from '../modules/proj/lib/agentTasks/eventKeyRebase.js';
import { deliveryPendingPlugin } from '../modules/team/api/graphql/deliveryPendingPlugin.js';
import { requestReadCachesPlugin } from './api/graphql/requestReadCachesPlugin.js';
import { requestHostKeyUseStorage, withRootFieldOrdinals } from '../shared/lib/requestHostKeyUse.js';
import { hostKeyUsePlugin } from '../modules/team/api/graphql/hostKeyUsePlugin.js';
import crypto from 'crypto';
import { mountTeamSpecSchemaRoutes } from '../modules/team/api/teamSpecSchema.js';
import { readTeamRecordKeys } from '../modules/team/lib/teamSpec/record.js';
import * as Sentry from '@sentry/node';
import { ApolloServer, type ApolloServerOptionsWithTypeDefs, type ApolloServerPlugin, type BaseContext } from '@apollo/server';
import { memoryPressurePlugin } from './api/graphql/memoryPressurePlugin.js';
import { expressMiddleware } from '@as-integrations/express4';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import express, { type Express } from 'express';
import { db } from '../shared/integrations/db/client.js';
import { mountSecretChangeCeremonyRoutes } from '../modules/platform/api/secretChangeCeremonyRoutes.js';
import { mountGrantSigningCeremonyRoutes } from '../modules/platform/api/grantSigningCeremonyRoutes.js';
import { mountGrantSelectionSigningCeremonyRoutes } from '../modules/platform/api/grantSelectionSigningCeremonyRoutes.js';
import { mountSecretRevealRoutes } from '../modules/platform/api/secretRevealRoutes.js';
import {
  oauthSurfaceRefusal,
  oauthSurfaceRefusalMessage,
  hasCurrentPlatformAdminRole,
  resolveCredentialContextWithStatus,
  portalHumanUserId,
} from '../modules/auth/middleware/auth.js';
import { bindPresentedSession } from '../modules/platform/lib/requestSessionBinding.js';
import { applyTrustProxy } from '../modules/auth/auth/trustedProxies.js';
import { assertProductionSigningSecret } from '../modules/auth/auth/signingSecret.js';
import { assertProductionAddresses } from '../shared/lib/ownAddresses.js';
import { assertRequiredNeedsFilled } from '../shared/lib/needs.js';
import './hooks.js';
import { impersonationReadOnlyPlugin } from '../modules/auth/api/graphql/impersonationReadOnlyPlugin.js';
import { staleSessionHeaderPlugin } from '../modules/platform/api/graphql/staleSessionHeaderPlugin.js';
import { signedOutRefDoorsPlugin } from '../modules/auth/api/graphql/signedOutRefDoorsPlugin.js';
import { billingOnlyPlugin } from '../modules/auth/api/graphql/billingOnlyPlugin.js';
import { workerCredentialSurfacePlugin } from './workerCredentialSurface.js';
import { isBillingOnlyPrincipal } from '../modules/auth/lib/auth/billingRole.js';
import { taskWarningsPlugin } from '../modules/proj/api/graphql/taskWarningsPlugin.js';
import type { Context } from './api/graphql/schema/resolvers.js';
import { querySourceCap, readGraphqlAdmissionConfig } from './api/graphql/admission.js';
import { loadOwnerDefaultLimits } from '../modules/auth/lib/ownerLimits/defaults.js';
import { loadOwnerDefaultMonthlyGrant } from '../modules/billing/lib/metering/periodGrant.js';
import { nodeContentMaxBytes } from '../modules/core/lib/nodeContentLimit.js';
import { complexityAdmissionPlugin } from './api/graphql/admissionComplexity.js';
import { deploymentSchema, moduleEndpoints } from './api/graphql/schema/deploymentSchema.js';
import { INSTALLED_MODULE_NAMES, moduleManifests, modules } from './modules.js';
import { recordInstalledModules } from '../modules/auth/lib/installedModules.js';
import { moduleGraphqlPaths } from '../shared/lib/moduleManifest.js';
import {
  formatGraphQLError,
  isExpectedClientError,
} from '../modules/core/api/graphql/formatError.js';
import { safeEqual } from '../shared/lib/constantTime.js';
import { sourceNamesRepo } from '../tools/gh/lib/gitSource.js';
import { controller } from './controller/controller.js';
import { syncGraphFromGithub } from '../tools/gh/integrations/github/syncGraphFromGithub.js';
import { assignRequestId, bindRequestId, REQUEST_ID_HEADER } from '../shared/lib/requestContext.js';
import { graphqlMountMatcher } from './requestMounts.js';
import { enterRequestWork, openRequestWork, slowRequestMs, stableCode } from '../shared/lib/telemetry/requestLine.js';
import { logDetail } from '../shared/lib/telemetry/jobLine.js';
import { startProcessMinuteLine } from '../shared/lib/telemetry/processLine.js';
import { noteCaller, noteSessionRefused, setWorkOutcome } from '../shared/lib/telemetry/workScope.js';
import { callerKind } from '../modules/auth/lib/callerKind.js';
import { requestTelemetryPlugin } from './api/graphql/requestTelemetryPlugin.js';
import { finishMcpRequestWork } from './mcp/requestWorkName.js';
import { respondInternalFault } from '../shared/lib/internalFault.js';
import { internalFaultErrorHandler } from './lib/internalFaultErrorHandler.js';
import { handleMcpRequest, handleMcpDelete, handleMcpSessionlessRequest, mcpServingMode, startMcpTransportSweepLoop } from './mcp/server.js';
import { startSecretChangeSweepLoop } from '../modules/platform/jobs/sweepSecretChanges.js';
import { startUsageGrowthReportLoop } from '../modules/analytics/jobs/usageGrowthReport.js';
import { startUsageReadFoldLoop } from '../modules/analytics/jobs/foldReadUsageEvents.js';
import { creditExpirySweepDisabledReason, startCreditExpirySweepLoop } from '../modules/billing/jobs/expireCreditGrants.js';
import { startChatToolTeardownSweepLoop } from '../modules/platform/jobs/sweepChatToolTeardown.js';
import { piiAccessSweepDisabledReason, startPiiAccessSweepLoop } from '../modules/platform/jobs/piiAccessSweep.js';
import { secretSweepDisabledReason, startSecretSweepLoop } from '../modules/platform/jobs/secretSweep.js';
import { startGitMirrorObligationSweepLoop } from '../tools/gh/jobs/sweepGitMirrorObligations.js';
import { startGrantLapseSweepLoop } from '../modules/platform/jobs/sweepGrantLapse.js';
import { startAppKeyCacheSweepLoop } from '../modules/platform/lib/secrets/appKeys.js';
import { startSessionReaperLoop } from '../modules/platform/jobs/reapSessions.js';
import { stopEmbeddingWorkerOutcome } from '../modules/core/jobs/embedNodes.js';
import { stopEmbeddingPublisherOutcome } from '../modules/core/services/embedding/enqueue.js';
import { settleStep, type EmbeddingStopOutcomes } from '../shared/lib/shutdownSteps.js';
import { startGitMirrorSubscriber } from '../tools/gh/integrations/github/nodeWrittenSubscriber.js';
import { GraphQLError, buildSchema, printSchema } from 'graphql';
import {
  encryptMemoryTargetRef,
  stageRequestMemoryKeys,
  MemoryUnlockError,
} from '../modules/core/lib/memoryUnlock.js';
import { requestFirstEncryptionStorage, requestKeyStorage } from '../modules/core/lib/requestKeys.js';
import { requestOperationKeyStorage, stageRequestOperationKey } from '../shared/lib/requestOperationKey.js';
import { emptyActor, requestActorStorage } from '../shared/lib/requestActor.js';
import { getBusClient } from '../shared/lib/bus/index.js';
import { startAppRunBusListener, startAppRunSweepLoop } from '../modules/platform/jobs/appRuns.js';
import { makeProdRunDeps } from '../modules/platform/jobs/appRunDeps.js';
import { startSchedulerLoop } from '../modules/platform/jobs/scheduler.js';
import { startTaskStallEvaluatorLoop } from '../modules/proj/jobs/taskStallEvaluator.js';
import { startTaskMatcherLoop } from '../modules/proj/jobs/taskMatcher.js';
import { startAccountLoginExpirySweepLoop } from '../modules/team/jobs/accountLoginExpirySweep.js';
import { mountWebhookRoutes } from '../modules/platform/api/webhooks.js';
import { mountHealthRoutes, type ReadinessSource } from './api/health.js';
import { mountCapabilitiesRoute } from './api/capabilities.js';
import { mountModuleEndpointsRoute } from './api/moduleEndpoints.js';
import { mountEmailEventRoutes } from '../modules/platform/api/emailEvents.js';
import { mountSlackEventRoutes } from '../modules/platform/api/slackEvents.js';
import { mountTelegramEventRoutes } from '../modules/platform/api/telegramEvents.js';
import { mountWebFetchEventRoutes } from '../modules/platform/api/webfetchEvents.js';
import { buildMicrosoftAuthUrl, getMicrosoftRedirectUri } from '../modules/platform/integrations/exchange/auth.js';
import { buildGmailAuthUrl, getGmailRedirectUri, isGmailConnectConfigured } from '../modules/platform/integrations/gmail/auth.js';
import {
  buildGoogleCalAuthUrl,
  getGoogleCalRedirectUri,
  isGoogleCalConnectConfigured,
} from '../modules/platform/integrations/googleCal/auth.js';
import {
  buildGoogleDriveAuthUrl,
  getGoogleDriveRedirectUri,
  isGoogleDriveConnectConfigured,
} from '../modules/platform/integrations/googleDrive/auth.js';
import { mountMailboxConnectRoutes } from '../modules/platform/integrations/mailboxConnect.js';
import { mapSessionOutcomeResult, recordSessionOutcome } from '../modules/platform/lib/sessionOutcome.js';
import { readRenamedHeader } from '../shared/lib/renamedRequestNames.js';

/**
 * #557: named once, because the raw-body capture in the body parser and the
 * route that consumes it have to agree. Two string literals that must match,
 * mounted a thousand lines apart, is how a signature check quietly stops being
 * fed the bytes it verifies.
 */
const GITHUB_WEBHOOK_PATH = '/github/webhook';

/** What Apollo takes as a resolver map for a schema given as text. */
type GraphqlResolvers = NonNullable<ApolloServerOptionsWithTypeDefs<Context>['resolvers']>;

// Report only unexpected GraphQL faults to Sentry — caller mistakes must not
// flood the issue stream.
//
// Timing gotcha: `didEncounterErrors` fires DURING execution, before
// `formatError` reshapes the response. So the typed client errors that
// `formatError` maps to stable codes (URN_NOT_QUALIFIED, BAD_USER_INPUT,
// AmbiguousLegacyUrnError, and the asset refusals) do NOT yet carry those
// codes here — Apollo has them as the default INTERNAL_SERVER_ERROR. We
// therefore classify the *original* error by TYPE, then fall back to the error
// code for Apollo's own client-error classes (validation, parse, …).
//
// BEING MAPPED IS NOT BEING SKIPPED (@copilot, PR #924). `isExpectedClientError`
// consults one shared list with `formatError` — so no second hand-kept
// `instanceof` chain lives here — but each entry declares `silenceInSentry`
// separately. For example, the asset refusals were for a while mapped for the
// wire but still REPORTED, because ASSET_BYTES_GONE (a missing object) had no
// other alarm; since #1140 the bytes-missing sweep and the restore path raise
// `asset.bytes_missing` where it is discovered, so they are silenced here now.
// Do not read the list as "everything formatError touches is silent here";
// read the flag.
const sentryApolloPlugin: ApolloServerPlugin<BaseContext> = {
  async requestDidStart() {
    return {
      async didEncounterErrors(ctx) {
        for (const err of ctx.errors) {
          const original = err.originalError ?? err;
          // Expected client errors reshaped by formatError — skip (they look
          // like INTERNAL_SERVER_ERROR at this stage).
          if (isExpectedClientError(original)) continue;
          // Apollo's own client-error codes (GRAPHQL_VALIDATION_FAILED,
          // GRAPHQL_PARSE_FAILED, BAD_USER_INPUT, …) are already on the raw
          // error and are never server faults.
          const code = err.extensions?.code as string | undefined;
          if (code && code !== 'INTERNAL_SERVER_ERROR') continue;
          Sentry.captureException(original, {
            tags: { graphql_operation: ctx.operationName ?? 'anonymous' },
          });
        }
      },
    };
  },
};

/**
 * Build the Express app. `readiness` (#2998) is what `/ready` reads: the
 * entry point passes the tracker for this process's first startup and its
 * shutdown signal. Omitted (tests that never start up), `/ready` answers
 * `starting`.
 */
/**
 * #7097: a refusal of the GraphQL context builder never reaches a plugin (Apollo answers it before any plugin runs), so
 * the request line takes its outcome here: the refusal's stable code, or `INTERNAL_SERVER_ERROR` for an error that is
 * not a GraphQL error (Apollo answers that one 500), and a superseded session is noted as refused. The error is
 * rethrown untouched.
 */
async function recordContextRefusal<T>(build: () => Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (error) {
    setWorkOutcome(error instanceof GraphQLError ? stableCode(error.extensions?.code) ?? 'ERROR' : 'INTERNAL_SERVER_ERROR');
    // A superseded session refuses wherever the context builder meets it; the line says the session was refused.
    if (isSessionSupersededError(error)) noteSessionRefused();
    throw error;
  }
}

export async function createServer({ readiness }: { readiness?: ReadinessSource } = {}): Promise<Express> {
  // #421: before anything else, so a weak signing secret never serves.
  assertProductionSigningSecret();
  // #7110: nor does a production server that was not told its own addresses.
  assertProductionAddresses();
  // #6153 (decision D2): a module's register may declare a slot the server cannot run without. `./hooks.js` fills the
  // registers when it is imported (above); a required slot nothing filled refuses the start here, naming the slot,
  // before any route, loop or database write. The registers of `core`, `auth` and the database client declare required
  // slots, and `./hooks.js` fills each of them, so this refuses only a composition that leaves one out.
  assertRequiredNeedsFilled();
  // AM Q13: absent leaves team record operations unavailable; an invalid
  // configured keyring refuses boot without echoing secret values.
  readTeamRecordKeys();
  const app = express();
  // Trust-proxy for spec 025-oauth-for-mcp (FR-006). Express must know
  // which upstream proxies it can trust so `req.protocol` resolves to
  // 'https' via X-Forwarded-Proto (otherwise the RFC 9728
  // `WWW-Authenticate: resource_metadata="..."` URL emitted on /mcp 401
  // would be `http://` and Claude Desktop refuses non-HTTPS metadata;
  // see EF-003) and `req.ip` returns the real client IP (matters for
  // the /oauth/register per-IP rate limit in Phase 2).
  //
  // - Dev: permissive `true` is fine for tunnel testing (cloudflared,
  //   ngrok). Anyone on the dev box can spoof X-Forwarded-* but that's
  //   not the production threat model.
  // - Production: trust only Cloudflare's published IP ranges. The
  //   list is fetched at boot from api.cloudflare.com/client/v4/ips
  //   with a 5s timeout, disk-cached for fail-safe-stale, refreshed
  //   daily (see src/auth/cloudflare-ips.ts and research §R-4).
  //
  // If the fetch AND cache both fail in NODE_ENV=production, boot
  // refuses (fail-closed) — emitting permissive `true` URLs in prod
  // is a security regression we won't accept silently. Dev tolerates
  // the failure path by retaining the permissive setting.
  //
  // #7195: TRUSTED_PROXIES adds the operator's own proxies (Caddy or nginx in front of the server) to Cloudflare's
  // ranges in production; a bad entry refuses boot in every environment (trustedProxies.ts).
  await applyTrustProxy(app);

  // #4111: a database logically restored without the event-key rebase holds agent_team_events keys this cluster never
  // issued, and the changed-since read would hide those rows. Refuse before any route, loop or listener exists AND
  // before the first database write of the bootstrap (gate-owner P9 ruling on #4116, comment 6848664427): it runs after
  // the non-writing trust-proxy validation above and BEFORE assertRateReadiness, which seeds missing rate metadata.
  // The check only reads. Restores go through scripts/ops/restore-with-rebase, whose output passes.
  await assertEventKeysLocal(db);

  // #6899 (decision D-2026-12-05-005): refuse when the database records a module this server lacks, before the first write
  // of the start and before any route or job; otherwise record the modules that are new to this database.
  await recordInstalledModules(db, INSTALLED_MODULE_NAMES);

  // Preserve trust-proxy boot validation before the first DB-writing readiness check (rate metadata seeding).
  // Both prerequisites still complete before this app can listen.
  await assertRateReadiness(db);

  // #557: a production deploy with no webhook secret refuses deliveries (the
  // route answers 503), so say so at BOOT rather than letting the operator
  // discover it from GitHub's delivery log. This warns instead of refusing to
  // boot on purpose: webhooks are one feature, and taking the whole API down
  // over them would trade a known-narrow exposure for a total outage.
  if (process.env.NODE_ENV === 'production' && !process.env.GITHUB_WEBHOOK_SECRET) {
    console.warn(
      '[webhook] GITHUB_WEBHOOK_SECRET is not set — POST /github/webhook will refuse ' +
        'every delivery with 503. Register it in Doppler to enable GitHub App ' +
        'installation events and push-triggered memory syncs.',
    );
  }

  // #1925: before the global CORS middleware, which allows the portal's origin WITH credentials; this
  // unauthenticated read answers any origin without them. See src/api/capabilities.ts.
  mountCapabilitiesRoute(app);
  // #6153 (D15a): the list of module endpoints, readable without a credential and before the global CORS
  // middleware for the same reason. See src/composition/api/moduleEndpoints.ts.
  mountModuleEndpointsRoute(app, modules);
  // #1789: the request id exists before anything that can fail, including body parsing and auth. After the capabilities
  // route on purpose: its answer is byte-identical and ETag-cached, and a per-request header would break both.
  app.use(assignRequestId);
  app.use(
    cors({
      origin: process.env.FRONTEND_URL || 'http://localhost:5173',
      credentials: true,
      // #1789: the portal reads the request id off a failed response to show it to the person.
      exposedHeaders: [REQUEST_ID_HEADER],
    }),
  );
  mountTeamSpecSchemaRoutes(app);
  // #6153: a module's own GraphQL endpoint takes the same body limit as /graphql.
  const graphqlPaths = ['/graphql', ...moduleGraphqlPaths(modules)];
  // #7097: a GraphQL request, and an MCP POST or DELETE, opens its work scope here, before any body parser, so a request
  // the parser or the source cap refuses still writes its line (the routes re-enter the scope with enterRequestWork).
  // Each is matched as Express matches it, case-insensitive: Apollo is mounted with app.use, which also serves every
  // subpath (/graphql/x), and /mcp is a route, which allows one trailing slash and no subpath. The GraphQL mounts are
  // normalised once (#7162): a trailing slash is dropped, a mount at the root refuses server creation, and the same
  // matcher decides the large-body limit below.
  // GET /mcp opens the long-lived SSE stream, which is no request to time, and writes none; neither does a CORS preflight.
  const openGraphqlWork = openRequestWork('graphql');
  const openMcpWork = openRequestWork('mcp', finishMcpRequestWork);
  const isGraphqlMount = graphqlMountMatcher(graphqlPaths);
  app.use((req, res, next) => {
    if (req.method !== 'OPTIONS' && isGraphqlMount(req.path)) return openGraphqlWork(req, res, next);
    const path = req.path.toLowerCase().replace(/\/$/, '') || '/';
    if (path === '/mcp' && (req.method === 'POST' || req.method === 'DELETE')) return openMcpWork(req, res, next);
    next();
  });
  // Default express.json cap is 100kb, which rejects large payloads such as
  // full-page HTML clips from the Web Clipper with 413. Raise it for
  // /graphql only — every other JSON endpoint (auth, webhooks, usage, ...)
  // keeps the default so oversized payloads can't tie up parsing there.
  const jsonParser = express.json();
  const jsonParserLarge = express.json({ limit: '25mb' });

  // #557: `/github/webhook` must HMAC the bytes GitHub actually signed, so it
  // gets its own parser that keeps the raw buffer as `req.rawBody`. Only that
  // route does — a global capture would pin a second copy of every request
  // body in memory until its response ended, to serve one endpoint.
  //
  // Mounted with `app.use(PATH, …)` so EXPRESS'S ROUTER decides what matches,
  // rather than a hand-rolled comparison that has to re-implement the same
  // rules. The first version of this compared `req.path === GITHUB_WEBHOOK_PATH`
  // and @codex caught it on PR #1237: Express's default non-strict routing
  // dispatches `/github/webhook/` to the handler while that equality is false,
  // so a correctly signed delivery to the trailing-slash URL would capture no
  // rawBody and be refused 400. Default routing is also case-INsensitive, so
  // `/GitHub/Webhook` had the same problem — two divergences from one string
  // compare, which is the argument for not writing the compare at all.
  //
  // This runs BEFORE the global parser below; body-parser sets `req._body`
  // once it has read the stream, so the global one then skips this route.
  app.use(
    GITHUB_WEBHOOK_PATH,
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use((req, res, next) => {
    if (isGraphqlMount(req.path)) {
      jsonParserLarge(req, res, next);
    } else {
      jsonParser(req, res, next);
    }
  });

  // Spec 025-oauth-for-mcp FR-016: mount cookie-parser globally so
  // downstream handlers can READ cookies via `req.cookies` (notably
  // Phase 2's /oauth/authorize consent screen, which checks for the
  // server-domain `amalit_token` cookie). Cookie *writing* goes
  // through `setRenamedCookie` (#4534) and doesn't need
  // this middleware; we mount it now so it's ready for Phase 2.
  // Replaces PR 137's hand-rolled `parseCookies` (R-3).
  app.use(cookieParser());

  // ---------------------------------------------------------------------------
  // Sign-in (auth's routes, `modules/auth/module.ts`), each at its place among the others
  // ---------------------------------------------------------------------------
  // The ceremony pages of core and platform stand between them, so auth names several mounts and not one.
  moduleManifests.auth.routes.providerSignIn(app);
  moduleManifests.auth.routes.oauth(app);
  moduleManifests.auth.routes.emailSignIn(app);
  moduleManifests.auth.routes.devLogin(app);
  moduleManifests.auth.routes.passkeyCeremony(app);
  // #1632 S2b-2 (cor:dmo:130:08): the signing ceremony page; mounted only when the signing switch is on (#1895).
  moduleManifests.core.routes.signingCeremony(app);
  // #3649 slice C: the grant signing ceremony, on the same switch.
  mountGrantSigningCeremonyRoutes(app);
  mountGrantSelectionSigningCeremonyRoutes(app);
  mountSecretChangeCeremonyRoutes(app);
  moduleManifests.auth.routes.actConfirmation(app);
  mountSecretRevealRoutes(app);
  moduleManifests.auth.routes.passkeySignIn(app);
  moduleManifests.auth.routes.freshSignIn(app);
  moduleManifests.auth.routes.session(app);

  // ---------------------------------------------------------------------------
  // GraphQL
  // ---------------------------------------------------------------------------

  // hadron-internal#3 L1-L3: fleet-wide bounds on every client-supplied document,
  // read here so a malformed value refuses boot.
  const admission = readGraphqlAdmissionConfig();
  // #5009: the deployment's default owner limits; a malformed value refuses boot.
  loadOwnerDefaultLimits();
  nodeContentMaxBytes(); // #5019: a malformed ceiling refuses boot
  slowRequestMs(); // #7097: a malformed AMALIT_SLOW_REQUEST_MS refuses boot
  logDetail(); // #7098: a malformed AMALIT_LOG_DETAIL refuses boot
  // #5022: the default monthly grant; a malformed value refuses boot. The effective amounts on one line (micro-cents).
  const monthlyGrant = loadOwnerDefaultMonthlyGrant();
  console.log(JSON.stringify({
    event: 'period_grant.config', user: monthlyGrant.user.toString(), organization: '0',
  }));
  // The effective L4 configuration, on one line, so ops can confirm the mode a deploy actually booted with.
  console.log(JSON.stringify({
    event: 'graphql.admission.config', mode: admission.complexityMode, maxDepth: admission.maxDepth,
    maxCost: admission.maxCost, listFactor: admission.listFactor, maxQueryBytes: admission.maxQueryBytes,
    maxTokens: admission.maxTokens, maxSelections: admission.maxSelections,
  }));
  /**
   * One GraphQL endpoint: its own Apollo instance over the schema given, the schema read at `<path>/schema`, and the
   * mount. #6153 (slice Y; decisions D15 and D15a): /graphql and each module's own endpoint are mounted by this one
   * function, so the query bounds, the request-scoped stores, the credential and session steps of the context, the
   * plugins and the error format cannot differ between them.
   */
  const mountGraphqlEndpoint = async (path: string, { typeDefs, resolvers: deploymentResolvers }: { typeDefs: string; resolvers: GraphqlResolvers }): Promise<void> => {
    const apollo = new ApolloServer({
      // #3021: shutdown belongs to src/index.ts. Apollo's default handler runs stop() and then re-raises the
      // signal (ApolloServer.js signalHandler), which killed the process in ~0.3 s before the stopping drain
      // window could run (Otto's rehearsal, real image under `doppler run`).
      stopOnTerminationSignals: false,
      // #2087: concealed errors must not depend on the deployment's NODE_ENV.
      includeStacktraceInErrorResponses: false,
      // #4593: Apollo 5 answers a variable-coercion error with HTTP 400 by default; 4 answered 200 with `errors`.
      // Keep the 4 answer: flipping it is a client-visible contract change (S2 of #4521), not part of the bump.
      status400ForVariableCoercionErrors: false,
      typeDefs,
      // #6234: each root field runs under its position in the operation, so a host key's one use row is in root-field order.
      resolvers: withRootFieldOrdinals(deploymentResolvers),
      plugins: [sentryApolloPlugin, impersonationReadOnlyPlugin, staleSessionHeaderPlugin, signedOutRefDoorsPlugin, billingOnlyPlugin, workerCredentialSurfacePlugin, taskWarningsPlugin, deliveryPendingPlugin, hostKeyUsePlugin, requestReadCachesPlugin, complexityAdmissionPlugin(admission), memoryPressurePlugin(), requestTelemetryPlugin],
      // #918 — typed client errors carry their stable `extensions.code`.
      // The mapping list lives beside the Sentry predicate that reads it.
      formatError: formatGraphQLError,
      // L2: graphql-js aborts the lexer at this many tokens (GRAPHQL_PARSE_FAILED, 400).
      parseOptions: { maxTokens: admission.maxTokens },
      // L3: Apollo's document-level rule, fragments expanded and memoized (GRAPHQL_VALIDATION_FAILED, 400).
      maxRecursiveSelections: admission.maxSelections,
    });
    await apollo.start();

    // #499 — schema discovery for CLI / raw-`amalit api` agents. Apollo
    // introspection is disabled in production (its default), yet `amalit api
    // <raw GraphQL>` is the documented fallback for anything the curated CLI
    // commands don't cover — which is unusable without the schema. Serve the SDL
    // at a stable route for any AUTHENTICATED principal (an anonymous scraper
    // still can't enumerate the API). Registered BEFORE the '/graphql' Apollo
    // mount so this exact path wins over that catch-all `app.use`.
    let sdlCache: string | null = null;
    const graphqlSdl = (): string => {
      if (sdlCache == null) {
        try {
          // Round-trip through the type system → validated, canonical SDL.
          sdlCache = printSchema(buildSchema(typeDefs));
        } catch {
          // typeDefs is already valid SDL (Apollo parsed it above); if the
          // stricter buildSchema ever rejects it, serve the raw source rather
          // than 500 the discovery route.
          sdlCache = typeDefs;
        }
      }
      return sdlCache;
    };
    app.get(`${path}/schema`, async (req, res, next) => {
      // Express 4 does not catch a rejected async handler, so an unexpected throw
      // (e.g. resolveAuthContext hitting a DB failure) would hang the request —
      // forward it to the error middleware instead.
      try {
        const { auth } = await resolveCredentialContextWithStatus(req, db);
        if (!auth.userId && !auth.appId) {
          res.status(401).json({ error: 'Authentication required to read the GraphQL schema.' });
          return;
        }
        const surfaceRefusal = oauthSurfaceRefusal(auth, 'account');
        if (surfaceRefusal) {
          // #1303: the prose is unchanged; `code` + `reason` make it matchable.
          res.status(403).json({ error: oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential is limited to the MCP surface.'), code: 'FORBIDDEN', ...surfaceRefusal });
          return;
        }
        // #5097: a billing-only principal reaches the two ledger writes and no other surface.
        if (isBillingOnlyPrincipal(auth)) {
          res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
          return;
        }
        await bindPresentedSession(req, db, auth);
        res.type('text/plain; charset=utf-8').send(graphqlSdl());
      } catch (err) {
        next(err);
      }
    });

    app.use(
      path,
      // L1 (hadron-internal#3): the query source bound, before anything else runs.
      querySourceCap(admission.maxQueryBytes),
      // Spec 041: establish the request-scoped key store BEFORE Apollo so the
      // context builder and every resolver run inside it. Keys staged here are
      // invisible to concurrent requests and vanish with the request's async
      // context — aborted responses included (PR-514 review, Codex P1 ×2).
      bindRequestId,
      // #7097: back into the request's work scope (opened before the body parser), so the context builder's own reads
      // count; one line per request is written when the response closes.
      enterRequestWork,
      (_req, _res, next) => requestKeyStorage.run(new Map(), next),
      (_req, _res, next) => requestFirstEncryptionStorage.run(new Map(), next),
      (_req, _res, next) => requestOperationKeyStorage.run({}, next),
      // #5989: whether a door of this request recorded a host key's use, which the nested field reads consult. #6234: and the
      // uses the request holds for its one row (hostKeyUsePlugin).
      (_req, _res, next) => requestHostKeyUseStorage.run({ doorRecorded: false, txRows: [] }, next),
      // #1610: the Worker / Agent behind this request's writes, filled by
      // resolveAuthContext from the validated session binding.
      (_req, _res, next) => requestActorStorage.run(emptyActor(), next),
      expressMiddleware(apollo, {
        context: async ({ req }) => recordContextRefusal(async () => {
          const { auth, credentialStatus } = await resolveCredentialContextWithStatus(req, db);
          // #7097: who called, as soon as the credential is read, so a refusal below still says it.
          noteCaller(callerKind(auth), 'none');
          const surfaceRefusal = oauthSurfaceRefusal(auth, 'account');
          if (surfaceRefusal) {
            // #1303: `code` and prose unchanged; `reason` & co. are additive.
            // `http.status: 403` replaces Apollo's context-failure 500 for THIS
            // error only (no global mapping change). The CLI keys on the envelope,
            // not the status, so the move is safe (hadron-cli, team chat #1313).
            throw new GraphQLError(oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential is limited to the MCP surface.'), {
              extensions: { code: 'FORBIDDEN', ...surfaceRefusal, http: { status: 403 } },
            });
          }
          try {
            await bindPresentedSession(req, db, auth);
          } catch (error) {
            // #3818: a pre-work refusal is not an ambiguous gateway/internal 5xx to clients.
            if (isSessionSupersededError(error)) throw new GraphQLError(error.message, {
              extensions: { ...error.extensions, http: { status: 409 } },
            });
            throw error;
          }
          noteCaller(callerKind(auth), auth.sessionId ? 'bound' : auth.sessionBindingRefused ? 'refused' : 'none');
          stageRequestOperationKey(readRenamedHeader(req, 'operation-key'), auth);
          // Stage caller-held unlock keys from the request header. Every
          // encrypt/decrypt call site consults sessionKeyCache.getByMemoryId,
          // which checks the request store first — this is the whole
          // stateless-unlock integration. A wrong key fails HERE (typed),
          // before any resolver.
          await stageRequestMemoryKeys(
            db,
            readRenamedHeader(req, 'memory-keys'),
            (auth as { userId?: string | null }).userId,
            {
              impersonated: !!(auth as { impersonation?: unknown }).impersonation,
              encryptMemoryTarget: () => encryptMemoryTargetRef(req.body),
            },
          ).catch((err) => {
            if (err instanceof MemoryUnlockError) {
              throw new GraphQLError(err.message, { extensions: { code: err.code } });
            }
            throw err;
          });
          const portalHuman = portalHumanUserId(auth);
          return { db, ...auth, credentialStatus, ...(portalHuman ? { portalHumanUserId: portalHuman } : {}) };
        }),
      }),
    );
  };
  await mountGraphqlEndpoint('/graphql', deploymentSchema());
  // #6153 (D15, D15a): a module that states a part of the API is served at its own path too, beside /graphql,
  // which keeps serving everything. The same deployment switches prune it (moduleEndpoints).
  // The list holds manifests of any module, so the resolver map's exact type is not known here. Apollo checks it
  // against the schema when the endpoint is built: a resolver for a field the part does not have refuses the start.
  for (const { path, typeDefs, resolvers } of moduleEndpoints(modules)) {
    await mountGraphqlEndpoint(path, { typeDefs, resolvers: resolvers as GraphqlResolvers });
  }

  // ---------------------------------------------------------------------------
  // REST endpoints
  // ---------------------------------------------------------------------------

  // REMOVED (#825): `POST /usage`. It was UNAUTHENTICATED — the only global
  // middleware is CORS, JSON, cookies, and the /graphql key store — and
  // resolved a caller-supplied `nodeLoc` with no memory scope and no access
  // check, stamping the resolved node's memoryId onto the row. Since #796/#799
  // scope usage analytics on UsageEvent.memoryId, anyone who could reach the
  // server could write events into another org's dashboards by naming a
  // guessable loc (`preflight`, `instructions`, …).
  //
  // Deleted rather than authenticated: nothing called it — verified across
  // every sibling repo, portal and CLI included — and `Mutation.recordUsage`
  // already covers the capability on the authenticated GraphQL surface, with
  // the metering chokepoint (`recordLlmUsage`) covering token-bearing spend.
  // An unauthenticated write endpoint with no callers is pure attack surface.

  /**
   * #556 — `POST /sessions/:id/outcome` requires a credential.
   *
   * It was reachable with none, so possession of a session id was enough to
   * overwrite a session's `outcome`, `outcomeRef` and arbitrary `outcomeMeta`
   * — and ids travel in the `x-amalit-session` header, in logs and in client
   * state, which makes "knows the id" a weak boundary.
   *
   * ## This RESTORES the design rather than reversing it
   *
   * The 2026-02-21 usage-data design is often quoted as "Amalit doesn't care
   * who sends it", which reads as deliberately open. That sentence is a lossy
   * summary. The design document it summarizes specifies:
   *
   *     POST /sessions/:sessionId/outcome
   *     Authorization: Bearer <api-key>
   *
   *     "The server doesn't care who sent it — it just stamps the session. The
   *      API key is still required (it's the access control layer), but the
   *      role is only `contributor` or higher. Any machine client with a valid
   *      key can report outcomes for any session. That keeps edge devices and
   *      CRM webhooks on equal footing."
   *
   * So "doesn't care who" means WHICH AUTHENTICATED CLIENT, not "no
   * credential". Two decisions had been collapsed into one sentence, and the
   * credential half was never implemented — the route has had no auth since
   * its first commit (6c3cfd1, the same day as the design).
   *
   * ## What changed in #1647 (supersedes the "any session" reading above)
   *
   * The per-session ownership check #556 asked for now exists, on Holger's rulings (cor:dmo:070:05): an outcome is a
   * session WRITE, so it takes the shared `requireSessionWriteAccess` gate, and strict-owner binding (cor:acl:010:02)
   * binds platform admins too. The "third system holding only the id" case is served by a pure App key reporting on
   * its own App's user-less session; it no longer reaches sessions a person is behind.
   */
  app.post('/sessions/:id/outcome', async (req, res) => {
    const { id } = req.params;
    const { outcome, outcomeRef, outcomeMeta } = req.body ?? {};
    try {
      // #2896: the validation, the surface refusal, the credential check and the write gate are ONE function shared
      // with the GraphQL `recordSessionOutcome`; this route only maps each answer onto its status and body.
      // `resolveAuthContext` does DB lookups, and in Express 4 a rejection above the try is an unhandled rejection
      // rather than a response (the #555 class), so the whole call stays inside it.
      const result = await recordSessionOutcome(db, async () => {
        const { auth } = await resolveCredentialContextWithStatus(req, db);
        // Keep the shared operation's credential/surface refusals ahead of execution metadata disclosure.
        if (!oauthSurfaceRefusal(auth, 'account') && (auth.userId || auth.appId)) await bindPresentedSession(req, db, auth);
        return { db, ...auth } as Context;
      }, {
        sessionId: id,
        outcome,
        outcomeRef,
        outcomeMeta,
      });
      const [status, body] = mapSessionOutcomeResult(result);
      res.status(status).json(body);
    } catch (err) {
      // A database fault is a 500, never "Session not found": reporting a connection-pool blip as a missing session
      // would send the caller chasing a session id that is perfectly fine.
      if (respondSessionSuperseded(res, err)) return;
      Sentry.captureException(err);
      respondInternalFault(res, 'sessions/outcome', err);
    }
  });

  /**
   * #556 — a brake on `POST /reload`. Defined here rather than in a shared
   * limiter module because it guards exactly one route and nothing else, the
   * same way the OAuth limiters sit beside theirs.
   *
   * Counted regardless of outcome, unlike the email send limiters: a 403 flood
   * is exactly what probing for an admin token looks like, and it should cost
   * the prober something. Ten a minute is far above the documented use (a CI
   * job after a push) and far below a loop.
   *
   * IN-PROCESS STORE, so the budget is per worker rather than per deployment
   * (@copilot, PR #1250 — the same caveat the OAuth limiters carry). Today
   * that is a distinction without a difference: the container runs ONE node
   * process (`Dockerfile` CMD is a single `pnpm tsx src/index.ts`), so
   * per-worker and per-deployment are the same number. It stops being true
   * the moment anything runs this behind pm2 or more than one replica, and
   * this limiter guards a more expensive operation than the others — so if
   * that day comes, this is the one that needs a shared store first.
   */
  const reloadRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limit_exceeded' },
  });

  // #556: `POST /reload` re-runs `controller.startup()` — a full graph sync of
  // every memory with a source, against the DB and against GitHub. It was
  // reachable with NO credential, so anyone who could reach the server could
  // hold it in a startup loop: DB churn, connection and CPU exhaustion, and
  // outbound git traffic, all unauthenticated and all free.
  //
  // Now platform ADMIN/OWNER only. There is no global auth guard on this file
  // — `resolveAuthContext` is invoked by the GraphQL context builder, so every
  // REST route added here is unauthenticated BY DEFAULT rather than by
  // decision, which is the structural half of #556 and is not fixed by this
  // commit.
  //
  // Checked for callers before gating, across 49 sibling repos and every CI
  // workflow: none. The README and hadronmem-core describe it as a CI
  // trigger ("called by CI after a push"), so it is documented surface rather
  // than dead code — which is why this authenticates rather than deleting it
  // the way #825 deleted `POST /usage`. A CI job can carry a token; an
  // anonymous internet cannot.
  app.post('/reload', reloadRateLimit, async (req, res) => {
    // Authentication runs INSIDE the try (@codex, PR #1250). `resolveAuthContext`
    // does DB lookups on the App-key and user-API-key paths, so a pool blip
    // rejects this await — and in Express 4 an async handler's rejection is not
    // forwarded to error middleware, which leaves the request hanging and
    // raises an unhandled rejection. That is the #555 class of defect, fixed
    // this week, reintroduced by putting an await above the try.
    try {
      const { auth } = await resolveCredentialContextWithStatus(req, db);
      const surfaceRefusal = oauthSurfaceRefusal(auth, 'account');
      if (surfaceRefusal) {
        // #1303: the prose is unchanged; `code` + `reason` make it matchable.
        res.status(403).json({ error: oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential is limited to the MCP surface.'), code: 'FORBIDDEN', ...surfaceRefusal });
        return;
      }

      await bindPresentedSession(req, db, auth);

      // Roles come from the CURRENT user row, not from a token or transport
      // snapshot (@copilot, PR #1250; #1251). Re-reading costs one indexed
      // lookup on a route that is about to do far more than that.
      //
      // An IMPERSONATION session is refused outright rather than having its
      // roles checked: it carries the TARGET user's identity with `roles: []`,
      // and an admin acting as someone else should not be re-sync'ing the
      // fleet through that seat.
      const isPlatformAdmin = await hasCurrentPlatformAdminRole(db, auth);

      if (!isPlatformAdmin) {
        // 404 rather than 403 for an ANONYMOUS caller would hide the route,
        // but it is documented in the README, so hiding it buys nothing and
        // costs a confusing error for the operator meant to use it.
        res.status(403).json({ error: 'Platform admin required' });
        return;
      }

      // #556: single-flight lives on the OPERATION (controller/startup.ts),
      // not here. A guard in this handler covered reloads and nothing else,
      // while `src/composition/index.ts` calls `startup()` directly at boot — so a CI
      // trigger arriving during the initial sync, which is the likeliest
      // moment for one, started a second sync over the same checkouts
      // (@codex, PR #1250).
      //
      // 409 rather than joining the running sync: a CI job calling this after
      // a push wants ITS commit synced, and a sync that began before that push
      // does not include it. A coalesced 200 would report "done" about work
      // that never saw the caller's change.
      const outcome = await controller.startup();
      if (outcome === 'skipped') {
        res.status(409).json({ error: 'A sync is already running' });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      if (respondSessionSuperseded(res, err)) return;
      Sentry.captureException(err);
      respondInternalFault(res, 'reload', err);
    }
  });

  // ---------------------------------------------------------------------------
  // GitHub App webhook
  // ---------------------------------------------------------------------------

  /**
   * Log REFUSED webhook deliveries, throttled per reason.
   *
   * Two opposing failure modes, and the first version only avoided one of
   * them. Silence was the original problem: a 401 storm, or the fail-closed
   * 503 after a deploy whose secret never reached the running process, emitted
   * nothing at all, and "no errors in the logs" was not evidence because there
   * were no lines to be absent.
   *
   * But this endpoint is UNAUTHENTICATED, so logging every refusal hands an
   * attacker an amplifier (@copilot, PR #1236): a sustained flood fills log
   * storage, costs ingestion money, and buries the real failure among a
   * million copies of itself. An unbounded log on an unauthenticated path is
   * itself a denial-of-service vector.
   *
   * So: FIRST refusal of each reason logs immediately, then that reason goes
   * quiet for a window and the next line reports how many were suppressed. One
   * attacker hammering `Invalid signature` therefore costs one line a minute
   * AND cannot hide a different reason appearing — a flood that silenced the
   * 503 you needed to see would reintroduce the original bug by other means.
   *
   * The reason set is a fixed internal vocabulary, never caller input, so this
   * map cannot grow without bound.
   */
  const refusalLogState = new Map<string, { windowStart: number; suppressed: number }>();

  /**
   * Throttle window, read per call so a test can drive both sides of the
   * behaviour against one booted server: 0 makes every refusal log (which is
   * what the per-reason cases assert), the default throttles.
   * `WEBHOOK_REFUSAL_LOG_WINDOW_MS` is not expected to be set in a deployment.
   */
  const refusalLogWindowMs = (): number => {
    const raw = process.env.WEBHOOK_REFUSAL_LOG_WINDOW_MS;
    if (raw === undefined || raw.trim() === '') return 60_000;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 60_000;
  };

  /**
   * `x-github-event` and `x-github-delivery` are attacker-controlled on an
   * unauthenticated route, so they are bounded and stripped to a conservative
   * charset before reaching a log line. Node already rejects CR/LF in header
   * values, so this is about length and legibility rather than log injection —
   * but a 64KB header echoed into an aggregator is its own amplifier.
   */
  const safeHeader = (value: unknown): string => {
    if (typeof value !== 'string' || value.length === 0) return 'unknown';
    const cleaned = value.slice(0, 64).replace(/[^A-Za-z0-9._-]/g, '?');
    return cleaned.length === 0 ? 'unknown' : cleaned;
  };

  const refuseWebhook = (
    req: express.Request,
    res: express.Response,
    status: number,
    reason: string,
  ) => {
    const now = Date.now();
    const state = refusalLogState.get(reason) ?? { windowStart: 0, suppressed: 0 };

    const windowMs = refusalLogWindowMs();
    if (now - state.windowStart >= windowMs) {
      const suppressed = state.suppressed;
      refusalLogState.set(reason, { windowStart: now, suppressed: 0 });
      const event = safeHeader(req.headers['x-github-event']);
      const delivery = safeHeader(req.headers['x-github-delivery']);
      console.warn(
        `[webhook] REFUSED ${status} — ${reason} (event=${event} delivery=${delivery}). ` +
          'No payload was processed.' +
          (suppressed > 0
            ? ` ${suppressed} further "${reason}" refusal(s) were suppressed in the previous ` +
              `${windowMs / 1000}s.`
            : ''),
      );
    } else {
      state.suppressed += 1;
      refusalLogState.set(reason, state);
    }

    res.status(status).json({ error: reason });
  };

  app.post(GITHUB_WEBHOOK_PATH, async (req, res) => {
    const secret = process.env.GITHUB_WEBHOOK_SECRET;
    if (!secret) {
      // #557, first half: verification used to be simply SKIPPED when the
      // secret was unset, which left the route below reachable unauthenticated
      // — forged `installation` events relink a GitHub App installation
      // (`organization.updateMany`) and forged `push` events trigger
      // `syncGraphFromGithub`. Outside production that stays permitted, because
      // it is how the route is exercised locally; in production it now fails
      // CLOSED. The boot warning above fires at the same time, so a
      // misconfigured deploy is loud before the first delivery rather than
      // after it.
      if (process.env.NODE_ENV === 'production') {
        refuseWebhook(req, res, 503, 'Webhook signature verification is not configured');
        return;
      }
    } else {
      const sig = req.headers['x-hub-signature-256'] as string | undefined;
      if (!sig) {
        refuseWebhook(req, res, 401, 'Missing signature');
        return;
      }
      // #557, second half: HMAC the bytes GitHub signed, not a re-serialization
      // of the parsed body. `JSON.stringify(req.body)` does not round-trip:
      // `\/` escapes are dropped, integer-like keys reorder to the front,
      // integers beyond 2^53 lose precision and `1.0` becomes `1`. Whether a
      // given delivery survived that depended on its CONTENT, which is worse
      // than failing always — an intermittent signature failure reads as a
      // flaky webhook and pressures an operator into unsetting the secret,
      // straight into the unauthenticated path above.
      //
      // `rawBody` is captured by the express.json `verify` hook for this path.
      // Its absence means the body never went through that parser, so there is
      // nothing trustworthy to compare and the delivery is refused rather than
      // silently falling back to the re-serialized form.
      const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
      if (!rawBody) {
        refuseWebhook(req, res, 400, 'Missing request body');
        return;
      }
      const expected = `sha256=${crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex')}`;
      // #555: compare through `safeEqual`, which length-checks BEFORE calling
      // `timingSafeEqual`. The bare call this replaces threw a RangeError on any
      // header whose length differed from the expected 71 bytes — and since this
      // handler is `async` and Express 4 does not forward async rejections to
      // error middleware, that throw became an unhandled rejection and
      // TERMINATED THE PROCESS. One unauthenticated `curl` was a full DoS.
      //
      // `safeEqual` is the shared helper in lib/constantTime.ts, whose own
      // docstring already named this line as one of the private copies to
      // consolidate. Reusing it is the point: a hardening change must not fork
      // four ways.
      if (!safeEqual(sig, expected)) {
        refuseWebhook(req, res, 401, 'Invalid signature');
        return;
      }
    }

    const event = req.headers['x-github-event'] as string | undefined;
    const { action, installation } = req.body ?? {};

    if (event === 'installation' && installation?.id) {
      const ghOrgLogin: string | undefined = installation.account?.login;
      if (ghOrgLogin) {
        if (action === 'created') {
          // urn-alias-exempt: `urn` here is a WHERE selector, not a write — the
          // data payload sets only githubInstallationId, so no URN moves and
          // there is nothing to alias. Flagged because the checker matches
          // `urn:` anywhere in the call rather than parsing out the data block,
          // which over-flags on purpose: a stray waiver costs one line, a missed
          // rename costs a published URN.
          const updated = await db.organization.updateMany({
            where: { urn: ghOrgLogin, githubInstallationId: null },
            data: { githubInstallationId: installation.id },
          });
          if (updated.count > 0) {
            console.log(`[webhook] Linked GitHub App installation ${installation.id} → org "${ghOrgLogin}"`);
          } else {
            console.warn(`[webhook] No unlinked org found with urn "${ghOrgLogin}"`);
          }
        } else if (action === 'deleted') {
          await db.organization.updateMany({
            where: { githubInstallationId: installation.id },
            data: { githubInstallationId: null },
          });
          console.log(`[webhook] Unlinked GitHub App installation ${installation.id} (org "${ghOrgLogin}")`);
        }
      }
    }

    // Push to default branch → sync the matching memory
    if (event === 'push') {
      const { ref, repository } = req.body ?? {};
      const defaultBranch = repository?.default_branch ?? 'main';
      if (ref === `refs/heads/${defaultBranch}` && repository?.full_name) {
        const fullName = repository.full_name as string;
        // #1145: `contains` is a cheap NARROWING, not an identity match. Prisma
        // compiles it to LIKE '%…%', and `_` and `%` are legal in a GitHub repo
        // name — `_` being a single-character wildcard, so a push to
        // `acme/my_repo` also selected a memory whose source was
        // `acme/myXrepo`: another tenant's repo, synced on our say-so, with no
        // ownership predicate anywhere beside it. The exact filter below
        // decides which rows are actually ours.
        const candidates = await db.memory.findMany({
          where: {
            deletedAt: null,
            source: { not: null },
            OR: [
              // Insensitive to match `sourceNamesRepo` below — a
              // case-sensitive LIKE in front of a case-insensitive comparison
              // drops the rows it exists to find (@copilot, PR #1247).
              { source: { contains: fullName, mode: 'insensitive' } },
            ],
          },
          include: { organization: true },
        });
        const memories = candidates.filter((m) => sourceNamesRepo(m.source, fullName));
        for (const memory of memories) {
          // Skip if the memory tracks a specific branch that doesn't match
          if (memory.readBranch && ref !== `refs/heads/${memory.readBranch}`) continue;
          console.log(`[webhook] Push to ${fullName}/${defaultBranch} → syncing memory "${memory.name}"`);
          // #5015 — an unattended sync: nobody to tell, so the owner-limit refusal takes the no-number form.
          syncGraphFromGithub(memory, { ownerLimitCaller: null }).catch((err) => {
            console.error(`[webhook] Sync failed for memory "${memory.name}":`, err);
          });
        }
      }
    }

    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Mailbox-connect OAuth (email capability tools — delegated permissions)
  // ---------------------------------------------------------------------------

  // One shared trio per provider (src/integrations/mailboxConnect.ts): the
  // #477 start-nonce handoff, the authorize redirect, and the callback that
  // forwards {code, redirectUri} to the provider tool. Microsoft = Exchange
  // (hadrontool-ms-exchange); Gmail = hadrontool-gmail (#580) — NOT
  // /auth/google, which is Sign-in-with-Google (#581).
  mountMailboxConnectRoutes(app, {
    provider: 'ms-exchange',
    routeName: 'microsoft',
    buildAuthUrl: buildMicrosoftAuthUrl,
    getRedirectUri: getMicrosoftRedirectUri,
    logPrefix: 'microsoft-oauth',
    // Fails safe (503) when unset — previously buildMicrosoftAuthUrl threw
    // inside the redirect handler AFTER burning the nonce.
    isConfigured: () => Boolean(process.env.MICROSOFT_CLIENT_ID),
  });
  mountMailboxConnectRoutes(app, {
    provider: 'gmail',
    routeName: 'gmail',
    buildAuthUrl: buildGmailAuthUrl,
    getRedirectUri: getGmailRedirectUri,
    logPrefix: 'gmail-oauth',
    // Fails safe until the mailbox GCP project's client is provisioned —
    // same posture as Google login (#583).
    isConfigured: isGmailConnectConfigured,
    // #2948: a Google account shared across services — the start accepts an
    // account hint (Google's login_hint) scoped to the caller's own Google
    // connections in the org.
    acceptsLoginHint: true,
  });
  // Google Calendar = hadrontool-google-cal — a CALENDAR connection on the
  // same rails (ExchangeConnection row, provider 'google-cal'). Separate
  // OAuth client from both Google login and the Gmail mailbox client
  // (sensitive vs restricted scope verification — see googleCal/auth.ts).
  mountMailboxConnectRoutes(app, {
    provider: 'google-cal',
    routeName: 'google-cal',
    buildAuthUrl: buildGoogleCalAuthUrl,
    getRedirectUri: getGoogleCalRedirectUri,
    logPrefix: 'google-cal-oauth',
    isConfigured: isGoogleCalConnectConfigured,
    // The calendar tool has no folder-subscription surface (no event plane
    // in v1) — don't POST a doomed inbox subscription on every connect.
    subscribeInbox: false,
    // #2948: same Google-account hint scope as the gmail start.
    acceptsLoginHint: true,
  });
  // Google Drive = hadrontool-google-drive — a DRIVE connection on the same
  // rails (ExchangeConnection row, provider 'google-drive'). Its own OAuth
  // client again: drive.readonly is a RESTRICTED scope (Gmail-tier CASA,
  // #750) and must not touch the login/gmail/calendar clients — see
  // googleDrive/auth.ts.
  mountMailboxConnectRoutes(app, {
    provider: 'google-drive',
    routeName: 'google-drive',
    buildAuthUrl: buildGoogleDriveAuthUrl,
    getRedirectUri: getGoogleDriveRedirectUri,
    logPrefix: 'google-drive-oauth',
    isConfigured: isGoogleDriveConnectConfigured,
    // No folder-subscription surface (no event plane in v1).
    subscribeInbox: false,
    // #2948: same Google-account hint scope as the gmail start.
    acceptsLoginHint: true,
  });

  // ---------------------------------------------------------------------------
  // Email events ingress (tool → core, #396 Phase 4)
  // ---------------------------------------------------------------------------

  // Normalized email events (email.received / email.sent) arrive here from
  // the provider capability tools over internal HTTP. The legacy
  // /exchange/webhook POC route (Graph notifications straight into core) is
  // gone — Graph now notifies the tool, which normalizes and forwards.
  mountEmailEventRoutes(app);

  // Normalized Slack events (slack.command / slack.interaction /
  // slack.message.received / slack.gap) arrive here from hadrontool-slack
  // (spec 043 Phase 2) — same CORE_EVENTS_TOKEN contract; dispatch dedupes
  // on (connectionId, envelopeId) because the tool's inbox is at-least-once.
  mountSlackEventRoutes(app);

  // Normalized Telegram events (telegram.*) arrive here from hadrontool-telegram (#597, Telegram phase 2) — same
  // CORE_EVENTS_TOKEN contract; dispatch claims (connectionId, eventId) because the tool's inbox is at-least-once.
  mountTelegramEventRoutes(app);

  // Durable webfetch poll events (poll.triggered / expired / failed) arrive
  // from hadrontool-webfetch. The core validates the origin-run binding,
  // dedupes, frames external excerpts, and mints an INTEGRATION AppRun before
  // acknowledging the sidecar's at-least-once delivery.
  mountWebFetchEventRoutes(app);


  // ---------------------------------------------------------------------------
  // MCP endpoint (Streamable HTTP transport)
  // ---------------------------------------------------------------------------

  // #1610: each MCP request gets its own actor holder (see requestActor.ts).
  // #2605: MCP_SERVING_MODE=sessionless (off by default, read per request) serves every method through the
  // sessionless path; anything else is today's sessionful serving.
  // #7097: POST and DELETE re-enter the work scope opened before the body parser; their request lines (one per tool
  // call) are written when the response closes. GET opens none (see where the scopes open).
  app.post('/mcp', bindRequestId, enterRequestWork, async (req, res) => {
    const handle = mcpServingMode() === 'sessionless' ? handleMcpSessionlessRequest : handleMcpRequest;
    await requestActorStorage.run(emptyActor(), () => handle(req, res));
  });

  app.get('/mcp', bindRequestId, async (req, res) => {
    const handle = mcpServingMode() === 'sessionless' ? handleMcpSessionlessRequest : handleMcpRequest;
    await requestActorStorage.run(emptyActor(), () => handle(req, res));
  });

  app.delete('/mcp', bindRequestId, enterRequestWork, async (req, res) => {
    const handle = mcpServingMode() === 'sessionless' ? handleMcpSessionlessRequest : handleMcpDelete;
    await requestActorStorage.run(emptyActor(), () => handle(req, res));
  });

  // OAuth dynamic client registration is not supported. MCP/LLM SDKs that
  // probe RFC 7591's /register endpoint when they see a 401 from /mcp expect
  // a JSON error (RFC 6749 §5.2 shape) — Express's default HTML 404 makes
  // them blow up with "JSON Parse error: Unrecognized token '<'". Return a
  // valid OAuth-shaped JSON error instead so the SDK surfaces a useful
  // message, and tell the caller to use Bearer auth with an App Key.
  app.all('/register', (_req, res) => {
    res.status(404).json({
      error: 'unsupported_grant_type',
      error_description:
        'OAuth dynamic client registration is not supported. Authenticate to /mcp with an App Key via the Authorization: Bearer hdr_app_… header.',
    });
  });

  // Spec 040 §8 — webhook triggers (/hooks/<secret>/<name>?hpt=...).
  mountWebhookRoutes(app, db);

  // Unauthenticated asset hotlinks (GET /assets/:id): core's mount (`modules/core/module.ts`), at its place among the
  // routes. Deliberately public and deliberately temporary — see the header of api/assetPublic.ts.
  moduleManifests.core.routes.publicAssets(app);

  // #1906: /health runs SELECT 1 through this pool, so a wedged pool reads
  // unhealthy. #2998: /ready adds the first startup and the shutdown signal
  // on top of the same probe. #1793: only readiness also checks the live rate
  // keyring/manifest; /health remains DB liveness, without configuration detail.
  mountHealthRoutes(app, db, { readiness, checkConfiguration: () => checkRateConfiguration(db) });

  // #430: interval-only retries of recorded Git failures; helper skips tests and the disable flag.
  startGitMirrorObligationSweepLoop(db);

  // #5608 (refs #1443): daily usage_events size and growth report (log line, optional Sentry alarm). Read-only, and
  // deliberately not part of /health or /ready (cor:api:270:01). The helper skips tests and the disable flag.
  startUsageGrowthReportLoop(db);
  // #5607: fold reads older than 90 days into daily per-node counts (dry run unless USAGE_READ_FOLD_APPLY=true).
  startUsageReadFoldLoop(db);

  // #5011 (Billing A4, cor:dmo:170:10): settle expired credit grants hourly for owners no read has reached. Reads
  // settle the owner at hand whatever this switch says.
  {
    const off = creditExpirySweepDisabledReason();
    if (off === null) startCreditExpirySweepLoop(db);
    else if (off !== 'NODE_ENV=test') console.warn(`credit_expiry_sweep.disabled reason=${off}`);
  }

  // Background job (#4847, cor:int:030:03): reconcile, cap and retry the chat tool teardown intents (Telegram, Slack) every 5 minutes.
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_CHAT_TOOL_TEARDOWN_SWEEP !== 'true') {
    startChatToolTeardownSweepLoop(db);
  }

  // #4003 (S8 of #3991) — App secret retention: superseded versions past SECRET_VERSION_RETENTION_DAYS or the
  // kept-versions cap, and events a year after their App is gone. Hourly. A disabled sweep is logged (plan #3991).
  {
    const off = secretSweepDisabledReason();
    if (off === null) startSecretSweepLoop(db);
    else if (off !== 'NODE_ENV=test') console.warn(`secret_sweep.disabled reason=${off} window_end_auto_delete=off`);
  }

  // #6321 — personal-data access records are deleted 13 months after they were recorded. Hourly. A disabled sweep is logged.
  {
    const off = piiAccessSweepDisabledReason();
    if (off === null) startPiiAccessSweepLoop(db);
    else if (off !== 'NODE_ENV=test') console.warn(`pii_access_sweep.disabled reason=${off} retention=off`);
  }

  startSecretChangeSweepLoop(db);

  // #4178 — end the grants of agents whose installation lapsed with no write door (licence expiry/revoke, deleted organization).
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_GRANT_LAPSE_SWEEP !== 'true') {
    startGrantLapseSweepLoop(db);
  }

  // #6899: auth's jobs (`modules/auth/jobs/authJobs.ts`), in their order, here, where the last of them stood. Each is
  // off in tests and behind its own switch, as it was here.
  for (const job of moduleManifests.auth.jobs) {
    if (job.disabledReason() === null) await job.start();
  }

  // Background job (#930, narrowed by #1114): end sessions past `expiresAt`,
  // stamping `autoExpiredAt`. Inactivity no longer ends anything — liveness is
  // derived at read time — so this loop honours the hard-expiry promise and
  // nothing else.
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_SESSION_REAPER !== 'true') {
    startSessionReaperLoop(db);
  }

  // #2261 — idle eviction of MCP transports. Its own timer on purpose: DISABLE_SESSION_REAPER must not also
  // switch off the bound on what the process holds in memory (the #2259 leak).
  if (process.env.NODE_ENV !== 'test') {
    startMcpTransportSweepLoop();
  }

  // #7098 — one `process.minute` line a minute: CPU, event-loop delay and utilisation, memory.
  if (process.env.NODE_ENV !== 'test') startProcessMinuteLine();

  // #1706 — agent-task stall evaluator: the four stall rules, owner-chain
  // escalation, and clearing stall marks. Idempotent per episode, so it needs
  // no claim race across instances.
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_TASK_STALL_EVALUATOR !== 'true') {
    startTaskStallEvaluatorLoop(db);
  }

  // #1707 — the matcher's sweep: records lapsed host registrations and assigns
  // queued tasks to workers free for work. Each assignment is a guarded update
  // under a per-worker lock, so overlapping runs never double-assign.
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_TASK_MATCHER !== 'true') {
    startTaskMatcherLoop(db);
  }

  // #6309 — the login expiry warning: every stored expiry is judged against the clock, so a host that stops reporting
  // still gets both warnings.
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_ACCOUNT_LOGIN_EXPIRY_SWEEP !== 'true') {
    startAccountLoginExpirySweepLoop(db);
  }

  // #3996 — the App secret key cache's sweep, on its OWN timer for the same reason: it is never behind
  // DISABLE_SECRET_SWEEP (or any sibling flag), so unwrapped App keys cannot outlive SECRET_APP_KEY_CACHE_TTL_MS.
  if (process.env.NODE_ENV !== 'test') {
    startAppKeyCacheSweepLoop();
  }

  // #6896: core's jobs (`modules/core/jobs/coreJobs.ts`), in their order, here, where the last of them stood: the
  // embedding worker, whose start is awaited, so the jobs below still start after it. Each is off in tests and
  // behind its own switch, as it was here.
  for (const job of moduleManifests.core.jobs) {
    if (job.disabledReason() === null) await job.start();
  }

  // Event pivot: the git mirror consumes evt.node.written.v1. Registers its
  // in-process fallback unconditionally (bus-off deployments keep mirroring)
  // and adds the durable bus subscription when a broker is up. Skipped in
  // tests, which drive handleNodeWrittenForGit directly.
  if (process.env.NODE_ENV !== 'test') {
    startGitMirrorSubscriber(db).catch((err) => {
      // Same boot posture as the embed listener: a subscribe failure must
      // not take boot down — the local fallback registered above the bus
      // attempt keeps mirroring.
      console.error('[git-mirror] failed to start bus subscriber (local fallback active):', err);
    });
  }

  // Spec 040 — headless runs: scheduler + run listener + sweep. The same
  // optional-bus posture: with NATS off the sweep executes runs directly.
  if (process.env.NODE_ENV !== 'test' && process.env.DISABLE_RUN_WORKER !== 'true') {
    const runDeps = makeProdRunDeps(db);
    startAppRunBusListener(db, runDeps).catch((err) => {
      console.error('[run-worker] failed to start bus listener (sweep continues):', err);
    });
    startAppRunSweepLoop(db, runDeps);
    if (process.env.DISABLE_SCHEDULER !== 'true') {
      startSchedulerLoop(db);
    }
  }

  // 039 Phase 1 — platform message bus (NATS JetStream). Optional by design
  // (D-2026-06-17-004): with NATS_URL unset getBusClient() resolves null and
  // features fall back to their DB-backed sweep loops — absence of a broker
  // never breaks boot or the API. Boot only establishes + logs the
  // connection; consumers are started by their features (the spec-039
  // webimport worker lands in Phase 4). getBusClient() writes the
  // bus.connected or bus.connect_failed line itself, with the host only
  // (#7149: NATS_URL may carry credentials).
  if (process.env.NODE_ENV !== 'test' && process.env.NATS_URL) {
    void getBusClient();
  }

  // Sentry — must be the last middleware, after every route/controller is
  // mounted, so it observes errors forwarded via next(err) from the auth,
  // OAuth, webhook and schema-discovery routes. GraphQL resolver errors do not
  // reach here (Apollo handles them internally) — they are captured by
  // sentryApolloPlugin instead. No-op when SENTRY_DSN is unset.
  Sentry.setupExpressErrorHandler(app);

  // #1789: a fault that reaches Express shows the caller the generic envelope, not Express's default stack page.
  app.use(internalFaultErrorHandler);

  // #3845: per-part outcomes (not one folded boolean), so the stop in src/index.ts can name a failing step.
  app.locals.stopEmbeddingWorker = (): Promise<EmbeddingStopOutcomes> => Promise.all([
    settleStep(stopEmbeddingWorkerOutcome(db)), settleStep(stopEmbeddingPublisherOutcome()),
  ]).then(([worker, publisher]) => ({ worker, publisher }));
  return app;
}
