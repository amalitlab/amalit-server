/**
 * hadron-server#6899 (pull request 5): the parts of serving `/mcp` with no connection held between requests (#2605) that
 * do not depend on sessions, moved out of `transportRegistry.ts` unchanged so the memory-only server serves `/mcp` through
 * the same code, not a copy of it (cor:api:260:01: the same refusals, the same concealed errors, the same bounds):
 *
 * - the in-flight admission before and after the credential is known, and the answers to a request over a bound (#5842,
 *   #6356);
 * - the credential step: which credential the request carries, and the 503, 401 and 403 answers (#5097, impersonation, the
 *   OAuth surface);
 * - the answers to a request that names two sessions and to `subscriptions/listen`;
 * - the SDK's stateless handler and its adapter, with the fallback answer when the adapter itself throws.
 *
 * What stays with `transportRegistry.ts` is what has sessions: the named session, the stored selections, the superseded
 * session's refusal. This file imports `auth`, `shared` and the composition's `mcp/` parts only, so a server without those
 * modules loads it (`src/composition/test/memoryOnlyImports6899.test.ts`).
 */
import type { Request, Response } from 'express';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { db } from '../../shared/integrations/db/client.js';
import { isBillingOnlyPrincipal } from '../../modules/auth/lib/auth/billingRole.js';
import { getServerOrigin } from '../../modules/auth/auth/oauth.js';
import { respondAccountSuspended } from '../../modules/auth/lib/registry/credentialSuspension.js';
import { oauthSurfaceRefusal, oauthSurfaceRefusalMessage, resolveCredentialContextWithStatus, type AuthContext } from '../../modules/auth/middleware/auth.js';
import { INTERNAL_ERROR_CODE } from '../../shared/lib/internalFault.js';
import { currentRequestId } from '../../shared/lib/requestContext.js';
import { mcpLog } from './mcp-log.js';
import { noteMcpCaller } from './requestWorkName.js';
import { sessionlessFaultFields, sessionlessFaultKind } from './sessionlessFault.js';
import {
  admitInFlight,
  batchCanNeverBeAdmitted,
  BATCH_TOO_LARGE_MESSAGE,
  IN_FLIGHT_REFUSAL_MESSAGE,
  IN_FLIGHT_RETRY_AFTER_SECONDS,
  inFlightPrincipalKey,
  MCP_BATCH_TOO_LARGE_CODE,
  MCP_IN_FLIGHT_LIMIT_CODE,
  noteInFlightRefusal,
  type InFlightBound,
  type InFlightSlot,
} from './sessionlessInFlight.js';

/** The `id` of a body that is ONE JSON-RPC request carrying one; null for a notification, a batch or anything else. */
export function singleRequestId(body: unknown): string | number | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const id = (body as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** The JSON-RPC messages of a request body (one, or a batch), tolerating any other shape. */
export function jsonRpcMessages(body: unknown): Array<{ method?: unknown; id?: unknown }> {
  const items = Array.isArray(body) ? body : [body];
  return items.filter((m): m is { method?: unknown; id?: unknown } => typeof m === 'object' && m !== null);
}

export const MCP_SESSION_HEADER_NAME = 'X-Amalit-Session';

/** Reuse the initialization 401 challenge for every request that carries no credential. */
export function respondMcpAuthenticationRequired(req: Request, res: Response): void {
  const origin = getServerOrigin(req);
  if (!origin) {
    res.status(400).json({ error: 'Missing Host header' });
    return;
  }
  const prmUrl = `${origin}/.well-known/oauth-protected-resource`;
  res.setHeader(
    'WWW-Authenticate',
    `Bearer realm="hadron", error="invalid_token", resource_metadata="${prmUrl}"`,
  );
  res.status(401).json({ error: 'Authentication required' });
}

/**
 * #5097 (hrn:node:hadronmemory.com:specs:cor:api:010:01, Decided: "Refuse"): a principal whose only platform role is
 * BILLING does the two ledger writes on GraphQL and nothing else, so `/mcp` refuses it with the ordinary 403 on every
 * path that resolves a credential: a new connection, each request on an open one, and sessionless serving. Answers
 * and returns true when it refused.
 */
export function refuseBillingOnlyMcp(auth: AuthContext, res: Response): boolean {
  if (!isBillingOnlyPrincipal(auth)) return false;
  res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
  return true;
}

/** #5842: the one answer to a request over either in-flight bound. */
export function respondInFlightLimit(req: Request, res: Response, bound: InFlightBound): void {
  noteInFlightRefusal(bound);
  res.setHeader('Retry-After', String(IN_FLIGHT_RETRY_AFTER_SECONDS));
  res.status(429).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: IN_FLIGHT_REFUSAL_MESSAGE, data: { code: MCP_IN_FLIGHT_LIMIT_CODE } },
    id: singleRequestId(req.body),
  });
}

/**
 * #6356 (QGA B, Holger 2026-12-13): the answer to a batch that no bound can ever admit. HTTP 400 and JSON-RPC `-32600`
 * with `id: null`, the shape of a whole batch's `SESSION_NAME_CONFLICT`; the ruled text, with no number and no wait time,
 * so no `Retry-After`: waiting never helps. Never `MCP_IN_FLIGHT_LIMIT`.
 */
export function respondBatchTooLarge(res: Response): void {
  res.status(400).json({
    jsonrpc: '2.0',
    error: { code: -32600, message: BATCH_TOO_LARGE_MESSAGE, data: { code: MCP_BATCH_TOO_LARGE_CODE } },
    id: null,
  });
}

/**
 * The first step of a sessionless request: one process slot is taken before authentication, which is itself database work
 * (#5842). A method that is answered 405 holds nothing and takes none. `admitted` is false when the request was answered.
 */
export function admitSessionlessRequest(req: Request, res: Response): { admitted: boolean; slot: InFlightSlot | null } {
  let slot: InFlightSlot | null = null;
  if (req.method === 'POST') {
    // #6356: one slot per JSON-RPC message, so a batch of N calls is counted as N: one now, the other N-1 once the
    // principal is known (#6581 security F1: before authentication a request is charged one slot, whatever it carries).
    // A batch that needs more slots than a bound holds in all is refused first: before authentication and before either
    // bound counts it, so the answer is the same for every caller, whatever is in flight, and changes no counter.
    const calls = Math.max(1, jsonRpcMessages(req.body).length);
    if (batchCanNeverBeAdmitted(calls)) {
      respondBatchTooLarge(res);
      return { admitted: false, slot: null };
    }
    slot = admitInFlight(res, calls);
    if (!slot) {
      respondInFlightLimit(req, res, 'process');
      return { admitted: false, slot: null };
    }
  }
  return { admitted: true, slot };
}

/**
 * The credential step of a sessionless request, in the order of a connection being opened (`openOrRejectMcpSession`), with
 * one difference: a database failure answers 503 here for the credential lookup, as it does below for what the caller
 * prepares. Returns the caller's `auth`, or null when it answered (405, 503, 401, 403, the in-flight limit).
 */
export async function authenticateSessionlessCredential(
  req: Request,
  res: Response,
  slot: InFlightSlot | null,
  /**
   * A server that cannot serve some principals says so here, and they are answered as no credential is (401), before the
   * request line names them and before they take a place in the in-flight bound, so their answer is the same whatever their
   * load. The full server serves every principal and passes none.
   */
  refuses?: (auth: AuthContext) => boolean,
): Promise<AuthContext | null> {
  // Before authentication, like the unknown-session 404 of the sessionful path: the answer is the same for everyone
  // and says nothing about any principal.
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
    return null;
  }

  let auth: AuthContext;
  try {
    auth = (await resolveCredentialContextWithStatus(req, db)).auth;
    if (refuses?.(auth)) {
      respondMcpAuthenticationRequired(req, res);
      return null;
    }
    noteMcpCaller(auth);
  } catch (error) {
    if (respondAccountSuspended(res, error)) return null; // amalit-server#9623
    mcpLog('error', 'mcp_sessionless_auth_failed', sessionlessFaultFields(error, { kind: sessionlessFaultKind(error) }));
    res.status(503).json({ error: 'Authentication temporarily unavailable' });
    return null;
  }
  if (auth.impersonation) {
    res.status(401).json({ error: 'Impersonation tokens are not accepted on /mcp' });
    return null;
  }
  const surfaceRefusal = oauthSurfaceRefusal(auth, 'mcp');
  if (surfaceRefusal) {
    res.setHeader('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="mcp"');
    res.status(403).json({ error: oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential does not grant MCP access'), code: 'FORBIDDEN', ...surfaceRefusal });
    return null;
  }
  // #5097: a billing-only principal does the ledger writes on GraphQL and opens no MCP connection.
  if (refuseBillingOnlyMcp(auth, res)) return null;
  if (!auth.appId && !auth.userId && !auth.clientId) {
    respondMcpAuthenticationRequired(req, res);
    return null;
  }
  // #5842: a client that left during authentication has given its slot back, so nothing more is done for it.
  if (slot?.abandoned()) return null;
  // #5842/#6356: the request's other process slots and its principal's slots, both at once or the whole request is
  // refused, as soon as the principal is known and before any further read for it.
  const refusedBy = slot ? slot.admitCalls(inFlightPrincipalKey(auth)) : null;
  if (refusedBy) {
    respondInFlightLimit(req, res, refusedBy);
    return null;
  }
  return auth;
}

/** A request that names two different sessions is refused before anything is read or bound: one request carries one selection. */
export function respondSessionNameConflict(req: Request, res: Response): void {
  res.status(400).json({
    jsonrpc: '2.0',
    error: { code: -32600, message: `This request does not name one session consistently: the ${MCP_SESSION_HEADER_NAME} header, the session argument of its calls and an amalit_end_session id must all name the same session. A call that names none runs on your stored selection, so in a batch either every call names the session or one ${MCP_SESSION_HEADER_NAME} header names it for all. Nothing was read or written.`, data: { code: 'SESSION_NAME_CONFLICT', header: MCP_SESSION_HEADER_NAME } },
    id: singleRequestId(req.body),
  });
}

/**
 * `subscriptions/listen` is a long-lived SSE response over POST, which nothing here drains and which would hold an
 * in-flight slot (#5842) for as long as the client stayed: answered with a typed refusal, never a stream that holds
 * the request open or an answer that drops it silently. Returns true when it answered.
 */
export function refuseSubscriptionsListen(req: Request, res: Response): boolean {
  const listen = jsonRpcMessages(req.body).find((m) => m.method === 'subscriptions/listen');
  if (!listen) return false;
  res.status(400).json({
    jsonrpc: '2.0',
    error: { code: -32601, message: 'subscriptions/listen is not supported by sessionless MCP serving.', data: { code: 'SUBSCRIPTIONS_LISTEN_UNSUPPORTED' } },
    // A batch is refused whole and no single request id stands for it (JSON-RPC 2.0 §5).
    id: singleRequestId(req.body),
  });
  return true;
}

/**
 * The answer to a failure while the caller's principal was being prepared. An outage keeps the 503 body. A bug is an
 * unexpected error (cor:api:260:01): same status, plus the generic code and the request id, so a caller can quote it and the
 * log line finds it. Nothing says which it was.
 */
export function respondPrepareFailure(res: Response, error: unknown): void {
  const kind = sessionlessFaultKind(error);
  mcpLog('error', 'mcp_sessionless_prepare_failed', sessionlessFaultFields(error, { kind }));
  const requestId = typeof res.locals?.requestId === 'string' ? res.locals.requestId : currentRequestId();
  res.status(503).json(kind === 'bug' && requestId
    ? { error: 'Authentication temporarily unavailable', code: INTERNAL_ERROR_CODE, requestId }
    : { error: 'Authentication temporarily unavailable' });
}

/** The key under the SDK's pass-through `authInfo.extra` that carries a server's principal. */
const SESSIONLESS_PRINCIPAL_KEY = 'amalitPrincipal';

export interface SessionlessAdapter<P> {
  /** Serve `req` as the stateless handler of the SDK, for `principal`. The one place the SDK's adapter is called. */
  serve(req: Request, res: Response, principal: P): Promise<void>;
  /** The same, for a request whose principal is already on it (`setPrincipal`); exported for the tests. */
  run(req: Request, res: Response): Promise<void>;
  /** Puts `principal` where the handler reads it. No credential goes in it: the SDK forwards it untouched and verifies nothing. */
  setPrincipal(req: Request, principal: P): void;
}

/**
 * The SDK's stateless handler and its Node adapter for one server factory. `factory` builds the whole tool surface for ONE
 * request's principal; it is never called without one (an instance built for nobody would be an unauthenticated tool surface).
 */
export function createSessionlessAdapter<P>(factory: (principal: P) => McpServer): SessionlessAdapter<P> {
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const principal = authInfo?.extra?.[SESSIONLESS_PRINCIPAL_KEY] as P | undefined;
      // Only the serving functions call this handler, and they always pass one. Building an instance for nobody
      // would be an unauthenticated tool surface, so refuse instead.
      if (!principal) throw new Error('sessionless MCP request reached the server factory without a principal');
      return factory(principal);
    },
    {
      // Fixed text only: an SDK error can quote request content.
      onerror: (error) => mcpLog('error', 'mcp_sessionless_handler_error', sessionlessFaultFields(error)),
    },
  );
  const expressAdapter = toNodeHandler(handler, {
    onerror: (error) => mcpLog('error', 'mcp_sessionless_adapter_error', sessionlessFaultFields(error)),
  });
  /**
   * The ONE place the sessionless adapter is called. The SDK's node adapter is typed against Node's own request and
   * response, and Express's extend them, so the call needs a cast; it is typed against the adapter's own signature here
   * (and nowhere else), so a change in that signature fails to compile at this line and not at a call site.
   */
  type AdapterCall = Parameters<typeof expressAdapter>;
  const callAdapter = (req: Request, res: Response): ReturnType<typeof expressAdapter> =>
    expressAdapter(req as AdapterCall[0], res as AdapterCall[1], req.body);

  /**
   * The adapter answers a conversion or handler failure itself (a 500 through its onerror fallback); the catch is for
   * what is left (a write to a response whose client went away), because Express 4 never answers a rejected async
   * handler and an unhandled rejection is process-fatal on current Node.
   */
  const run = async (req: Request, res: Response): Promise<void> => {
    try {
      await callAdapter(req, res);
    } catch (error) {
      mcpLog('error', 'mcp_sessionless_adapter_threw', sessionlessFaultFields(error));
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        const requestId = typeof res.locals?.requestId === 'string' ? res.locals.requestId : currentRequestId();
        try {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal error', ...(requestId ? { data: { code: INTERNAL_ERROR_CODE, requestId } } : {}) },
            id: null,
          });
        } catch {
          // The fallback write failed too (the client went away between the checks and the write): nothing is left to answer.
          res.destroy();
        }
      } else res.destroy();
    }
  };
  const setPrincipal = (req: Request, principal: P): void => {
    // The SDK forwards `req.auth` to the factory untouched and verifies nothing itself. No credential goes in it.
    (req as Request & { auth?: unknown }).auth = { token: '', clientId: '', scopes: [], extra: { [SESSIONLESS_PRINCIPAL_KEY]: principal } };
  };
  return {
    run,
    setPrincipal,
    async serve(req, res, principal) {
      setPrincipal(req, principal);
      await run(req, res);
    },
  };
}
