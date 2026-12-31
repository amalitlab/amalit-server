/**
 * hadron-server#6899 (pull request 2, "one server frame"): one GraphQL endpoint as every server of this image mounts it:
 * its own Apollo instance over the schema given, the schema read at `<path>/schema`, the request-scoped stores and the
 * credential step of the context. #6153 (slice Y; decisions D15 and D15a): /graphql and each module's own endpoint are
 * mounted by this one function, so the query bounds, the request-scoped stores, the credential and session steps of the
 * context, the plugins and the error format cannot differ between them.
 *
 * The plugins and the session step are input: they belong to modules a server may not have (the session binding is
 * `platform`'s). This file loads nothing of a module above `core` (pinned by
 * `src/composition/test/serverFrame6899.test.ts`).
 */
import * as Sentry from '@sentry/node';
import { ApolloServer, type ApolloServerOptionsWithTypeDefs, type ApolloServerPlugin, type BaseContext } from '@apollo/server';
import { expressMiddleware } from '@as-integrations/express4';
import type { Express, Request } from 'express';
import { GraphQLError, buildSchema, printSchema } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import type { PrismaClient } from '../../generated/prisma/index.js';
import {
  oauthSurfaceRefusal,
  oauthSurfaceRefusalMessage,
  resolveCredentialContextWithStatus,
  portalHumanUserId,
  type AuthContext,
} from '../../modules/auth/middleware/auth.js';
import { isBillingOnlyPrincipal } from '../../modules/auth/lib/auth/billingRole.js';
import { AccountSuspended } from '../../modules/auth/lib/registry/credentialSuspension.js';
import { callerKind } from '../../modules/auth/lib/callerKind.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { formatGraphQLError, isExpectedClientError } from '../../modules/core/api/graphql/formatError.js';
import { encryptMemoryTargetRef, stageRequestMemoryKeys, MemoryUnlockError } from '../../modules/core/lib/memoryUnlock.js';
import { requestFirstEncryptionStorage, requestKeyStorage } from '../../modules/core/lib/requestKeys.js';
import { requestHostKeyUseStorage, withRootFieldOrdinals } from '../../shared/lib/requestHostKeyUse.js';
import { withRootFieldClassCharge } from '../rateClassCharge.js';
import { bindRequestId } from '../../shared/lib/requestContext.js';
import { requestOperationKeyStorage, stageRequestOperationKey } from '../../shared/lib/requestOperationKey.js';
import { emptyActor, requestActorStorage } from '../../shared/lib/requestActor.js';
import { enterRequestWork, stableCode } from '../../shared/lib/telemetry/requestLine.js';
import { noteCaller, noteSessionRefused, setWorkOutcome } from '../../shared/lib/telemetry/workScope.js';
import { readRenamedHeader } from '../../shared/lib/renamedRequestNames.js';
import { querySourceCap, type GraphqlAdmissionConfig } from '../api/graphql/admission.js';
import { withUrnTextBudget } from '../../shared/lib/urnTextBudget.js';

/** What Apollo takes as a resolver map for a schema given as text. */
export type GraphqlResolvers = NonNullable<ApolloServerOptionsWithTypeDefs<Context>['resolvers']>;

/**
 * The step that settles the session a request names (`X-Hadron-Session`), after its credential is read and before any
 * resolver runs. `bind` sets the session on `auth`, or marks it refused (`sessionBindingRefused`), or throws a refusal;
 * `isRefusal` tells such a refusal from a fault: the GraphQL context answers it 409 with its own code, and the request
 * line notes the session as refused. The frame asks `isRefusal` of the very error `bind` threw and notes the refusal
 * there, before it wraps it for the 409; it asks again of whatever the context builder throws, which for a refusal is
 * that wrap (same message and extensions, a new object), so a step that matches by identity is still noted once.
 */
export interface SessionStep {
  bind(req: Request, db: PrismaClient, auth: AuthContext): Promise<void>;
  isRefusal(error: unknown): error is GraphQLError;
}

/** What every GraphQL endpoint of one server shares. */
export interface GraphqlFrame {
  /** hadron-internal#3 L1-L3: the bounds on every client-supplied document. */
  readonly admission: GraphqlAdmissionConfig;
  /** hadron-internal#115 (QGK = A): the URN text one request may make the server read, in UTF-16 code units. */
  readonly urnTextBudget: number;
  /**
   * Apollo's plugins, in the order they run, built afresh for each endpoint: the frame calls this once per Apollo
   * instance, because a plugin may keep the state of the one instance it serves (memoryPressurePlugin's sampling timer,
   * which its serverWillStop clears, and its in-flight counts; the admission log budget).
   */
  readonly plugins: () => readonly ApolloServerPlugin<Context>[];
  readonly sessionStep: SessionStep;
}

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
export const sentryApolloPlugin: ApolloServerPlugin<BaseContext> = {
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
 * #7097: a refusal of the GraphQL context builder never reaches a plugin (Apollo answers it before any plugin runs), so
 * the request line takes its outcome here: the refusal's stable code, or `INTERNAL_SERVER_ERROR` for an error that is
 * not a GraphQL error (Apollo answers that one 500), and a refused session is noted as refused. The error is
 * rethrown untouched.
 */
async function recordContextRefusal<T>(build: () => Promise<T>, sessionStep: SessionStep): Promise<T> {
  try {
    return await build();
  } catch (error) {
    setWorkOutcome(error instanceof GraphQLError ? stableCode(error.extensions?.code) ?? 'ERROR' : 'INTERNAL_SERVER_ERROR');
    // A refused session refuses wherever the context builder meets it; the line says the session was refused.
    if (sessionStep.isRefusal(error)) noteSessionRefused();
    throw error;
  }
}

/**
 * One GraphQL endpoint: its own Apollo instance over the schema given, the schema read at `<path>/schema`, and the
 * mount.
 */
export async function mountGraphqlEndpoint(
  app: Express,
  path: string,
  { typeDefs, resolvers: deploymentResolvers }: { typeDefs: string; resolvers: GraphqlResolvers },
  { admission, urnTextBudget, plugins, sessionStep }: GraphqlFrame,
): Promise<void> {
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
    // #9611: the root fields the rate class table marks `charged` charge their class first. Count-only: over the limit the answer is
    // the one it was; an unreadable policy store refuses the call RATE_LIMITED (#9673, blind F4).
    resolvers: withRootFieldOrdinals(withRootFieldClassCharge(deploymentResolvers)),
    plugins: [...plugins()],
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
      await sessionStep.bind(req, db, auth);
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
    // hadron-internal#115: the request's budget for URN text, opened here, after the body parser, like the stores below it.
    (_req, _res, next) => withUrnTextBudget(urnTextBudget, next),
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
        const { auth, credentialStatus } = await resolveCredentialContextWithStatus(req, db).catch((error: unknown) => {
          // amalit-server#9623: a suspended person's credential is answered 403 ACCOUNT_SUSPENDED, never as anonymous.
          if (error instanceof AccountSuspended) {
            throw new GraphQLError(error.message, { extensions: { code: 'ACCOUNT_SUSPENDED', http: { status: 403 } } });
          }
          throw error;
        });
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
          await sessionStep.bind(req, db, auth);
        } catch (error) {
          // #3818: a pre-work refusal is not an ambiguous gateway/internal 5xx to clients.
          if (sessionStep.isRefusal(error)) {
            // Noted on the step's own error: the wrap below is a new object, which a step need not recognise.
            noteSessionRefused();
            throw new GraphQLError(error.message, {
              extensions: { ...error.extensions, http: { status: 409 } },
            });
          }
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
      }, sessionStep),
    }),
  );
}
