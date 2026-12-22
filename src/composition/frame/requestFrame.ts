/**
 * hadron-server#6899 (pull request 2, "one server frame"): the request middleware every server of this image mounts, from
 * the unauthenticated reads that stand before CORS to the cookie parser. It takes the modules and the module routes that
 * must stand among the middleware as input, so a server made of fewer modules mounts the same steps in the same order.
 *
 * It loads nothing of a module above `core` (pinned by `src/composition/test/serverFrame6899.test.ts`): a module's own
 * route is passed in by the server that has the module.
 */
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import { moduleGraphqlPaths, type ModuleManifest } from '../../shared/lib/moduleManifest.js';
import { assignRequestId, REQUEST_ID_HEADER } from '../../shared/lib/requestContext.js';
import { openRequestWork } from '../../shared/lib/telemetry/requestLine.js';
import { mountCapabilitiesRoute } from '../api/capabilities.js';
import { mountModuleEndpointsRoute } from '../api/moduleEndpoints.js';
import { finishMcpRequestWork } from '../mcp/requestWorkName.js';
import { graphqlMountMatcher } from '../requestMounts.js';

/** What the request frame takes from the server that mounts it. */
export interface RequestFrameInput {
  /** The modules this server has: their endpoints are listed at `GET /modules` and take the GraphQL body limit. */
  readonly modules: readonly ModuleManifest[];
  /** Routes of the server's modules that stand after CORS and before the body parsers (today `team`'s spec schemas). */
  readonly beforeBodyParsing?: (app: Express) => void;
  /** Paths whose JSON body is also kept as raw bytes in `req.rawBody`, for a route that checks a signature over them. */
  readonly rawBodyPaths?: readonly string[];
}

/** Mounts the request middleware on `app`, in the order every server keeps. */
export function mountRequestFrame(app: Express, { modules, beforeBodyParsing, rawBodyPaths = [] }: RequestFrameInput): void {
  // #1925: before the global CORS middleware, which allows the portal's origin WITH credentials; this
  // unauthenticated read answers any origin without them. See src/composition/api/capabilities.ts.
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
  beforeBodyParsing?.(app);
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
  for (const path of rawBodyPaths) {
    app.use(
      path,
      express.json({
        verify: (req, _res, buf) => {
          (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
        },
      }),
    );
  }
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
}
