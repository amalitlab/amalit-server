/**
 * amalit-server#8912: the bounded graph route, `GET /core/v1/graph/memories/:memoryId?nodes=&edges=`.
 *
 * It answers one memory's most recent live nodes (`id`, `name`, `kind`) and the live edges whose two ends are both among
 * them, as index pairs into the node list. Its size is set by the caps, never by the memory: at most
 * `GRAPH_VIEW_MAX_NODES` nodes (default 5000) and `GRAPH_VIEW_MAX_EDGES` edges (default 20000). The portal lays out and
 * draws what it gets (amalit-portal#2697); nothing here computes a layout. It is an added read: `memoryNodes` and
 * `memoryEdges` (cor:api:110) are unchanged and keep their own switch, `GRAPH_VIEW_DISABLED`.
 *
 * - **Off by default.** While `GRAPH_VIEW_ROUTE_ENABLED` is not `true`, the handler calls `next()` without answering, so
 *   Express answers exactly as for an unknown path.
 * - **GET only** (#8943). HEAD and every other method pass to `next()` before any limit or read. The route is mounted
 *   with `route().all` so that Express never writes its own OPTIONS answer for it, which would name the path while it is off.
 * - **Access.** The caller is resolved as `/graphql` resolves it (`resolveCredentialContextWithStatus`, the OAuth surface
 *   refusal). The read gate is the shared `getAccessibleMemoryIds`, through `readableMemoryIdOrNull`. A missing, soft-deleted
 *   or unreadable memory answers one `MEMORY_NOT_FOUND` (cor:api:140:03), whose body names nothing the caller sent. A
 *   caller who reads a memory only through branch grants is refused like `memoryNodes` refuses it: the per-memory gate
 *   does not reach it.
 * - **Only the two ends' memory.** Every node is in the addressed memory, and an edge is sent only when both its ends are
 *   among the nodes sent, so an edge into another memory never appears and nothing about an unreadable node is returned.
 * - **No heavy column.** Both reads name their columns; `content`, `data`, `properties`, `description` and `abstract` are
 *   never selected (cor:api:110:01).
 * - **No session.** A request that names a session (the session header) is refused: the step that binds one is the
 *   composition's, so the route never serves a request as if it named none (cor:aut:020:02). A billing-only principal is
 *   refused, as on `/graphql` (cor:api:010:01).
 * - **Rate.** First 120 a minute per client address in this process, before the credential is read; then 60 a minute per
 *   principal (else per address) in the shared limiter, before any refusal, a refused credential's too.
 * - **Refusals** follow cor:api:260:01: the `X-Request-Id` header on every answer, a typed body `{ error, code, requestId }`
 *   with fixed text, and an unexpected fault passed to the server's fault tail (the generic code and the request id).
 */
import type { Express, NextFunction, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator, MemoryStore } from 'express-rate-limit';
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import {
  oauthSurfaceRefusal, oauthSurfaceRefusalMessage, resolveCredentialContextWithStatus,
} from '../../auth/middleware/auth.js';
import { RateLimited, admitGraphViewRate } from '../../auth/lib/rateLimit/index.js';
import { transportRateIdentity } from '../../auth/lib/rateLimit/identity.js';
import { isBillingOnlyPrincipal } from '../../auth/lib/auth/billingRole.js';
import { readRenamedHeader } from '../../../shared/lib/renamedRequestNames.js';
import { readableMemoryIdOrNull, type Context } from './graphql/schema/resolvers.helpers.js';

export const GRAPH_VIEW_ROUTE_PATH = '/core/v1/graph/memories/:memoryId';
export const GRAPH_VIEW_DEFAULT_MAX_NODES = 5000;
export const GRAPH_VIEW_DEFAULT_MAX_EDGES = 20000;

/**
 * Requests a minute per client address, in this process, judged before the credential is read (the issue's "per client IP
 * before authentication"), so a flood from one address costs no credential lookup and no database admission. Looser than
 * the per-principal 60, for several people behind one address; the per-principal admission still follows.
 */
export const GRAPH_VIEW_ADDRESS_PER_MINUTE = 120;
const ADDRESS_WINDOW_MS = 60_000;
const addressStore = new MemoryStore();

/** For tests: forget every address's count in this process. */
export async function resetGraphViewAddressLimit(): Promise<void> {
  await addressStore.resetAll();
}

/** Is the route switched on? Read per call, so a restart turns it off and a test can flip it. */
export function isGraphViewRouteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GRAPH_VIEW_ROUTE_ENABLED === 'true';
}

/** A ceiling: a positive whole number in decimal, at most ten digits, nothing else (no sign, no exponent, no spaces). */
const POSITIVE_INT = /^[1-9][0-9]{0,9}$/;
/** A request parameter: any positive whole number in decimal, however long; one past a ceiling is clamped to it. */
const POSITIVE_DIGITS = /^[1-9][0-9]*$/;

/** Fixed text: names the variable and the expected shape, never the value it holds. */
export class GraphViewConfigurationError extends Error {
  constructor(name: string) { super(`${name} must be a positive whole number.`); }
}

/** The two ceilings. An unset variable is its default; a set one that is not a positive whole number refuses. */
export function graphViewCeilings(env: NodeJS.ProcessEnv = process.env): { nodes: number; edges: number } {
  const read = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    if (!POSITIVE_INT.test(raw)) throw new GraphViewConfigurationError(name);
    return Number(raw);
  };
  return { nodes: read('GRAPH_VIEW_MAX_NODES', GRAPH_VIEW_DEFAULT_MAX_NODES), edges: read('GRAPH_VIEW_MAX_EDGES', GRAPH_VIEW_DEFAULT_MAX_EDGES) };
}

/** One request parameter: absent → the ceiling; a positive whole number of any length → clamped to the ceiling; anything else → null. */
export function requestedLimit(raw: unknown, ceiling: number): number | null {
  if (raw === undefined) return ceiling;
  if (typeof raw !== 'string' || !POSITIVE_DIGITS.test(raw)) return null;
  return Math.min(Number(raw), ceiling);
}

export interface GraphViewAnswer {
  nodes: Array<{ id: string; name: string; kind: string }>;
  edges: Array<[number, number]>;
  limits: { nodes: number; edges: number };
  truncated: { nodes: boolean; edges: boolean };
}

/**
 * The answer for a memory the caller may read: its `limits.nodes` most recent live nodes, newest first by
 * `coalesce(content_changed_at, created_at)` (not `updated_at`, which housekeeping writes move), the id as the tie-break;
 * then up to `limits.edges` live edges with both ends among them, in id order. One row past each cap says whether it cut.
 */
export async function graphViewOf(db: PrismaClient, memoryId: string, limits: { nodes: number; edges: number }): Promise<GraphViewAnswer> {
  const rows = await db.$queryRaw<Array<{ id: string; name: string; node_type: string }>>(Prisma.sql`
    SELECT n.id, n.name, n.node_type
    FROM nodes n
    WHERE n.memory_id = ${memoryId} AND n.deleted_at IS NULL
    ORDER BY COALESCE(n.content_changed_at, n.created_at) DESC, n.id DESC
    LIMIT ${limits.nodes + 1}`);
  const truncatedNodes = rows.length > limits.nodes;
  const nodes = rows.slice(0, limits.nodes).map((r) => ({ id: r.id, name: r.name, kind: r.node_type }));
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const ids = nodes.map((n) => n.id);
  const edgeRows = ids.length === 0 ? [] : await db.$queryRaw<Array<{ source_id: string; target_id: string }>>(Prisma.sql`
    SELECT e.source_id, e.target_id
    FROM edges e
    WHERE e.source_id = ANY(${ids}::text[]) AND e.target_id = ANY(${ids}::text[]) AND e.deleted_at IS NULL
    ORDER BY e.id
    LIMIT ${limits.edges + 1}`);
  const truncatedEdges = edgeRows.length > limits.edges;
  const edges = edgeRows.slice(0, limits.edges).map((e): [number, number] => [index.get(e.source_id)!, index.get(e.target_id)!]);
  return { nodes, edges, limits, truncated: { nodes: truncatedNodes, edges: truncatedEdges } };
}

const requestIdOf = (res: Response): string | undefined => (typeof res.locals?.requestId === 'string' ? res.locals.requestId : undefined);

/** A typed refusal (cor:api:260:01): fixed text, the code, the request id; nothing the caller sent. */
function refuse(res: Response, status: number, code: string, error: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ ...extra, error, code, requestId: requestIdOf(res) });
}

export function mountGraphViewRoute(app: Express, db: PrismaClient): void {
  // A malformed ceiling refuses boot, as the rate limiter's configuration does, rather than serving with a guess.
  graphViewCeilings();
  const addressLimit = rateLimit({
    windowMs: ADDRESS_WINDOW_MS,
    limit: GRAPH_VIEW_ADDRESS_PER_MINUTE,
    store: addressStore,
    standardHeaders: false,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? '', 56),
    // As `GET /capabilities`: bodiless, and Retry-After is the fixed window, the same for every caller.
    handler: (_req, res) => { res.set('Retry-After', String(ADDRESS_WINDOW_MS / 1000)).status(429).end(); },
  });
  app.route(GRAPH_VIEW_ROUTE_PATH).all(async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' || !isGraphViewRouteEnabled()) {
      next();
      return;
    }
    // A per-caller answer: no cache keeps it (as the ceremony pages).
    res.set('Cache-Control', 'no-store');
    try {
      // Before the credential is read: an address over its limit is answered here and costs nothing more.
      const admitted = await new Promise<boolean>((resolve, reject) => {
        Promise.resolve(addressLimit(req, res, (error?: unknown) => (error ? reject(error) : resolve(true))))
          .then(() => { if (res.headersSent) resolve(false); }, reject);
      });
      if (!admitted) return;
      const { auth, credentialStatus } = await resolveCredentialContextWithStatus(req, db);
      // Admitted before any refusal, so a refused credential is counted too: it has no principal, so its client address
      // is the key (the issue's "per client IP before authentication").
      try {
        await admitGraphViewRate(db, auth.limiterIdentity ?? transportRateIdentity(auth, req.ip));
      } catch (error) {
        if (!(error instanceof RateLimited)) throw error;
        res.set('Retry-After', String(error.extensions.retryAfterSeconds ?? 60)).status(429).end();
        return;
      }
      if (credentialStatus === 'refused') {
        refuse(res, 401, 'UNAUTHENTICATED', 'A valid credential is required.');
        return;
      }
      const surface = oauthSurfaceRefusal(auth, 'account');
      if (surface) {
        refuse(res, 403, 'FORBIDDEN', oauthSurfaceRefusalMessage(surface, 'This OAuth credential is limited to the MCP surface.'), { ...surface });
        return;
      }
      // #5097 (cor:api:010:01): a billing-only principal reaches no surface that checks no role; `/graphql` refuses it too.
      if (isBillingOnlyPrincipal(auth)) {
        refuse(res, 403, 'FORBIDDEN', 'Forbidden');
        return;
      }
      // cor:aut:020:02: a session the request names would confine the caller (or, unbound, reach nothing). The session step
      // that binds one is the composition's (`bindPresentedSession`, `platform`), which this route does not run; so a
      // request that names a session is refused outright, never served as if it named none. The portal names none.
      if (readRenamedHeader(req, 'session') !== undefined) {
        refuse(res, 400, 'SESSION_NOT_ACCEPTED', 'This route does not take a session.');
        return;
      }
      const ceilings = graphViewCeilings();
      const nodes = requestedLimit(req.query.nodes, ceilings.nodes);
      const edges = requestedLimit(req.query.edges, ceilings.edges);
      if (nodes === null || edges === null) {
        refuse(res, 400, 'INVALID_LIMIT', 'nodes and edges must be positive whole numbers.');
        return;
      }
      const memoryId = await readableMemoryIdOrNull({ db, ...auth, credentialStatus } as Context, req.params.memoryId);
      if (!memoryId) {
        refuse(res, 404, 'MEMORY_NOT_FOUND', 'Memory not found.');
        return;
      }
      res.json(await graphViewOf(db, memoryId, { nodes, edges }));
    } catch (error) {
      next(error);
    }
  });
}
