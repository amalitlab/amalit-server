/**
 * Spec 025-oauth-for-mcp Phase 2 — MCP-compliant OAuth 2.1
 * Authorization Server.
 *
 * **Phase 2A:** discovery endpoints —
 *   - `GET /.well-known/oauth-protected-resource` (PRM per RFC 9728)
 *   - `GET /.well-known/oauth-authorization-server` (AS metadata per RFC 8414)
 *
 * **Phase 2B:** Dynamic Client Registration —
 *   - `POST /oauth/register` (DCR per RFC 7591)
 *
 * **Phase 2C:** consent + AuthCode issuance —
 *   - `GET  /oauth/authorize` (consent screen + Option-C sign-in)
 *   - `POST /oauth/authorize` (CSRF-protected approve/deny + AuthCode mint)
 *
 * **Phase 2D (this commit):** token redemption — the final piece that
 * closes the OAuth dance —
 *   - `POST /oauth/token` (PKCE verify + race-safe redemption + mint)
 *
 * The AS metadata response is what Claude Desktop fetches before
 * walking the OAuth dance — see spec §"Design constraints from
 * empirical findings (PR 137)" for the two empirical findings these
 * endpoints have to satisfy:
 *
 *   - **EF-001** — Claude Desktop's backend probes AS metadata and
 *     silently bails when `registration_endpoint` is absent. We MUST
 *     advertise the DCR endpoint (Phase 2A) AND it must respond
 *     successfully when the client follows up (Phase 2B).
 *   - **EF-002** — RFC 8414's default `token_endpoint_auth_methods_supported`
 *     is `["client_secret_basic"]`, which leads spec-compliant
 *     clients to expect a client secret. Public-client / PKCE-only
 *     auth issues no secret; we MUST explicitly declare `["none"]`.
 */

import { AUTH_COOKIE_NAME } from './cookieName.js';
import { ACCOUNT_SUSPENDED_BODY, isSuspendedHere, respondAccountSuspended } from '../lib/registry/credentialSuspension.js';
import { buildAuthRateAdmission } from './authRate.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { doubleCsrf, type DoubleCsrfUtilities } from 'csrf-csrf';
import { decodeJwt } from 'jose';
import { db } from '../../../shared/integrations/db/client.js';
import { accessEpochOf, signInTokenEnded, signJwt, type AmalitJwtPayload } from './jwt.js';
import { verifyAuthenticatedJwt, SignInNotLive, lockLiveSignInRoot } from './signIn.js';
import { lockAuthorityAnchors } from '../lib/auth/authorityAnchors.js';
import { isBillingOnlyPrincipal } from '../lib/auth/billingRole.js';
import { CONSENT_TEMPLATE } from './consent.template.js';
import { withBrandHeader } from './hadron-header.template.js';
import { brandName } from '../../../shared/lib/brandName.js';
import { CODE_PAGE_TEMPLATE, CODE_PAGE_WORDS_ADDRESS, CODE_PAGE_WORDS_CODE } from './code-page.template.js';
import {
  EMAIL_ENTRY_TEMPLATE,
  EMAIL_SENT_TEMPLATE,
  REVIEW_CODE_TEMPLATE,
} from './email-entry.template.js';
import {
  buildEmailRecipientRateLimit,
  buildEmailSendPerIpRateLimit,
  EMAIL_MAX_LENGTH,
  sendMagicLink,
  TOKEN_EXPIRY_MINUTES,
} from './email.js';
import { buildReviewCodeRateLimit, isReviewDemoEmail, reviewDemoUserFor } from './reviewDemo.js';
import { requireSignupBotCheck } from './turnstile.js';
import { isServerLocalPath } from './server-local-path.js';
import { SIGNIN_PROMPT_EMAIL_FALLBACK, SIGNIN_PROMPT_TEMPLATE } from './signin-prompt.template.js';
import { START_AGAIN_FROM_APP, START_AGAIN_LINK, START_AGAIN_TEMPLATE, SWITCH_CHOICE_TEMPLATE } from './switch-account.template.js';
import {
  DEFAULT_SIGN_IN_ORDER,
  defaultLoginProvider,
  signInProviderLabel,
  isSignInProviderConfigured,
} from './signInProviders.js';
import { redirectAnchor } from './redirectAnchor.js';
import { isLoopbackRedirect } from './loopbackRedirect.js';
import { isLiveOAuthClient, oauthClientExpiresAt } from '../lib/oauthClientLifetime.js';
import { oauthIssuedVia } from './oauthIssuedVia.js';
import {
  SUPPORTED_OAUTH_SCOPES,
  USER_API_KEY_LABEL_MAX_LEN,
  mintUserApiKeyInTx,
  type OAuthScope,
} from '../middleware/auth.js';
import { respondInternalFault, respondOAuthServerError } from '../../../shared/lib/internalFault.js';
import { clearRenamedCookie, expireFormerCookie, readRenamedParsedCookie, setRenamedCookie } from '../../../shared/lib/renamedRequestNames.js';
import { AccountSuspended, assertMayStartSignIn } from '../lib/registry/signInGate.js';

/**
 * Validate a `BASE_URL` env-var value for OAuth-metadata use. Exported
 * for direct unit testing. Returns the validated string when valid,
 * `null` when unset, throws on malformed input.
 *
 * Note: `BASE_URL` is also consumed by `src/modules/auth/auth/email.ts`,
 * `src/modules/auth/auth/github.ts`, and `src/modules/platform/integrations/exchange/auth.ts`, where
 * it's read without validation (default `http://localhost:${PORT}` on
 * unset; raw concat into URLs). This OAuth-side validation is stricter
 * because the value flows into RFC 8414's `issuer` field, which is
 * byte-equality-compared by spec-compliant clients. The strictness
 * doesn't impose anything on the other consumers — they still get
 * `process.env.BASE_URL` raw — but it does mean a malformed
 * production `BASE_URL` will refuse to boot via this module's IIFE.
 * That's the right fail-loud posture: if `BASE_URL` is wrong here it's
 * wrong everywhere else too.
 *
 * The strict shape is `scheme://host[:port]` with **no trailing slash**
 * and **no path component**. Scheme MUST be lowercase `http://` or
 * `https://` (canonical form for byte-equality comparison; see below).
 * Host MUST be a DNS-safe ASCII hostname: alphanumerics, `.`, `-`.
 * Explicitly NOT supported:
 *   - underscores in hostnames (RFC 1035-style strictness; k8s service
 *     DNS that uses `service_name.namespace.svc.cluster.local` won't
 *     work — out of scope, widen the regex if needed)
 *   - IPv6 bracket notation (`https://[::1]:4000`) — out of scope; v6-only
 *     deployments would need to add `\[[0-9a-fA-F:]+\]` as a host
 *     alternative
 *   - uppercase or mixed-case schemes (`HTTPS://...`) — RFC 3986 says
 *     schemes are case-insensitive but the OAuth issuer claim is
 *     compared verbatim; we enforce canonical-lowercase to match
 *
 * Rationale for strictness: this string flows into RFC 8414's `issuer`
 * field and is compared for exact equality by spec-compliant clients
 * (Claude Desktop, MCP Inspector) against the issuer claim they cached
 * at discovery time. A trailing slash, a path, a port mismatch, or a
 * scheme-case difference all cause silent rejection at the client side.
 * Failing loud at boot is the right posture.
 */
export function validateBaseUrl(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  // Strict: lowercase scheme + DNS-style host + optional port. Explicitly
  // NOT allowed: trailing slash, path, query (`?`), fragment (`#`), any
  // whitespace, IPv6 bracket notation, underscores, uppercase scheme.
  // The charset is the ASCII hostname subset (alphanumeric + `.` + `-`).
  if (!/^https?:\/\/[A-Za-z0-9.\-]+(:\d+)?$/.test(raw)) {
    throw new Error(
      `BASE_URL must be of the form '<scheme>://<host>' or ` +
        `'<scheme>://<host>:<port>' (scheme = lowercase http or https) ` +
        `with no trailing slash, no path, no query, no fragment, ` +
        `and no whitespace. Got: ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

/**
 * Resolved when the OAuth routes are mounted (#7697). When set, every consumer of `getServerOrigin`
 * uses this value verbatim — bypassing the per-request `req.protocol +
 * req.get('host')` derivation. That removes the dependency on
 * `trust proxy` + `X-Forwarded-Proto` correctness for OAuth metadata
 * URLs, which are advertised once at discovery time and must be stable.
 *
 * `BASE_URL` is the project-wide canonical-origin env var, also used
 * by `src/modules/auth/auth/email.ts`, `src/modules/auth/auth/github.ts`, and
 * `src/modules/platform/integrations/exchange/auth.ts`. Same value here so all server-
 * emitted absolute URLs agree on the same origin.
 *
 * Production deployments behind any TLS-terminating proxy (Cloudflare,
 * load balancer, etc.) SHOULD set this. Without it, a single
 * misconfigured request (or a momentary `trust proxy` mishap) emits
 * `http://` URLs in the AS metadata, which Claude Desktop refuses to
 * accept (EF-003).
 *
 * Local dev / tests leave it unset and use the per-request derivation
 * (so the listener's random port is reflected naturally; setting a
 * fixed value would break `127.0.0.1:<port>`-bound tests). The other
 * `BASE_URL` consumers have inconsistent unset-defaults:
 * `src/modules/auth/auth/email.ts`, `src/modules/auth/auth/github.ts`, and
 * `src/composition/mcp/server.ts:getDeploymentInfo` all use
 * `http://localhost:${process.env.PORT || 4000}` (with `||` so empty
 * strings fall back — PR-194 review aligned the three);
 * `src/modules/platform/integrations/exchange/auth.ts` hardcodes
 * `http://localhost:4000` regardless of `PORT`. This consumer takes
 * a fourth path: per-request derivation, because OAuth metadata needs
 * to reflect the request's actual host during local-dev cloudflared-
 * tunnel testing. Centralizing the consumers behind one helper
 * is a known follow-up; see gemini's PR #163 review.
 */
// Vite (which vitest is built on) owns the `BASE_URL` env var
// globally: it derives the value from `config.base` (default `/`)
// and writes it to `process.env.BASE_URL` for every test run, via
// the same mechanism that exposes `import.meta.env.BASE_URL` to
// browser code. Without filtering, the strict validator throws at
// module load during every vitest run, blocking the test suite.
//
// The carve-out is **scoped to NODE_ENV === 'test'** so production
// keeps its fail-loud posture: a production server that somehow
// ended up with `BASE_URL=/` still throws at boot rather than
// silently emitting derived-from-headers URLs. The collision is a
// test-environment-specific tooling artifact; we treat it as one.
//
// #7697: the value is judged when the OAuth routes are mounted (`buildOAuthRouter`, which the server's start runs), not
// when this file loads. Loading it throwing meant every entry file that imports auth's manifest (so a hand-run
// script in `scripts/jobs/`) failed on a malformed `BASE_URL` it never uses. A server with a malformed value still
// refuses to start: the mount throws.
// The raw value (and the test-mode carve-out above) is read at load, as before; only the judging moves.
const RAW_BASE_URL =
  process.env.NODE_ENV === 'test' && process.env.BASE_URL === '/' ? undefined : process.env.BASE_URL;
let baseUrlOverride: { value: string | null } | undefined;
function resolveBaseUrlOverride(): string | null {
  baseUrlOverride ??= { value: validateBaseUrl(RAW_BASE_URL) };
  return baseUrlOverride.value;
}

/**
 * Canonical server-origin resolver. Used by every public-facing URL
 * builder (PRM, AS metadata, `/mcp` 401 `WWW-Authenticate`).
 *
 * Precedence:
 *   1. `BASE_URL` env var (production-recommended).
 *   2. `${req.protocol}://${req.get('host')}` (dev fallback).
 *
 * Throws, naming `BASE_URL`, when the env var is malformed, at the first call as at the mount (#8249): a caller never
 * gets a header-derived origin in place of a value the server refuses to start with.
 *
 * Returns `null` only when the env var is unset AND the request lacks
 * a Host header (RFC 7230 §5.4 says that can't happen on a well-formed
 * HTTP/1.1 request; the caller emits a 400 in that case).
 */
export function getServerOrigin(req: Request): string | null {
  const override = resolveBaseUrlOverride();
  if (override) return override;
  const host = req.get('host');
  if (!host) return null;
  return `${req.protocol}://${host}`;
}

/**
 * RFC 9728 Protected Resource Metadata. Tells MCP-spec-compliant
 * clients (Claude Desktop, MCP Inspector) which Authorization Server
 * to use to obtain credentials for the `/mcp` resource.
 *
 * Note: this builder bakes in the assumption that the Authorization
 * Server and the Resource Server are co-located on the same origin.
 * Today they are (Amalit runs both on the same listener). RFC 9728
 * explicitly allows a split deployment (`authorization_servers` can
 * be any URL); if that's ever needed, accept an explicit AS origin
 * rather than reusing the resource origin.
 *
 * Shape spec: <https://datatracker.ietf.org/doc/html/rfc9728#section-3>.
 */
export function buildProtectedResourceMetadata(origin: string): Record<string, unknown> {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...SUPPORTED_OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
  };
}

/**
 * RFC 8414 OAuth Authorization Server Metadata. Tells MCP-spec-
 * compliant clients which endpoints to use for the OAuth dance.
 *
 * Critical fields per spec/research:
 *   - `registration_endpoint` — must be advertised (EF-001).
 *   - `code_challenge_methods_supported: ["S256"]` — PKCE S256 only
 *     (no "plain"; see contracts/oauth-endpoints.md).
 *   - `token_endpoint_auth_methods_supported: ["none"]` — explicit
 *     declaration that this is a public client / PKCE-only AS
 *     (EF-002; RFC 8414 default would otherwise be client_secret_basic).
 *   - `grant_types_supported: ["authorization_code"]` — refresh is
 *     stubbed (see spec Out of Scope).
 *
 * Shape spec: <https://datatracker.ietf.org/doc/html/rfc8414#section-2>.
 */
export function buildAuthorizationServerMetadata(origin: string): Record<string, unknown> {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...SUPPORTED_OAUTH_SCOPES],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

/**
 * Cache-Control value for discovery metadata. Metadata changes only
 * when the AS surface itself changes, which is rare. A 1-day TTL
 * keeps Cloudflare's edge + per-client caches from re-hitting Express
 * for every probe (Claude Desktop refreshes on every reconnect).
 */
const DISCOVERY_CACHE_CONTROL = 'public, max-age=86400';

/** Express request handler for PRM. Emits 400 when Host is missing. */
export function handleProtectedResourceMetadata(req: Request, res: Response): void {
  const origin = getServerOrigin(req);
  if (!origin) {
    // RFC 7230 §5.4 requires Host on every HTTP/1.1 request. Without
    // it we can't synthesize the `resource` URL. Same posture as
    // /mcp's missing-Host branch.
    res.status(400).json({ error: 'Missing Host header' });
    return;
  }
  res.setHeader('Cache-Control', DISCOVERY_CACHE_CONTROL);
  res.json(buildProtectedResourceMetadata(origin));
}

/** Express request handler for AS metadata. Emits 400 when Host is missing. */
export function handleAuthorizationServerMetadata(req: Request, res: Response): void {
  const origin = getServerOrigin(req);
  if (!origin) {
    res.status(400).json({ error: 'Missing Host header' });
    return;
  }
  res.setHeader('Cache-Control', DISCOVERY_CACHE_CONTROL);
  res.json(buildAuthorizationServerMetadata(origin));
}

// ── /oauth/register (RFC 7591 Dynamic Client Registration) ───────────

/**
 * Validate the `redirect_uris` field of a DCR request per FR-010.
 *
 * RFC 7591 §2 is permissive about URI shape (any URI scheme is
 * formally allowed); we tighten to the subset that's actually safe
 * to use as an OAuth callback:
 *   - non-empty array;
 *   - each entry parses as an absolute URL with scheme + authority;
 *   - no fragment (`#…`) — fragments leak via Referer + can't carry
 *     OAuth callback params anyway (RFC 6749 §3.1.2).
 *
 * Returned cause string flows verbatim into the
 * `error_description` field of the 400 response, so it's
 * human-readable but contains no PII.
 */
/**
 * Caps that bound the size of a single DCR request. Without these,
 * Express's 100kb JSON limit still allows ~1500 URLs or a single
 * ~50kb URL through — silly shapes that legitimate clients never
 * send but that bloat the DB row.
 *
 * 20 redirect_uris is generous (Claude Desktop registers exactly 1);
 * 2048 chars matches the most common URL-length cap in browsers and
 * HTTP servers.
 */
const REDIRECT_URIS_MAX_ENTRIES = 20;
const REDIRECT_URI_MAX_LENGTH = 2048;

function validateRedirectUris(
  value: unknown,
):
  | { ok: true; uris: string[] }
  | { ok: false; cause: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, cause: 'redirect_uris must be a non-empty array' };
  }
  if (value.length > REDIRECT_URIS_MAX_ENTRIES) {
    return {
      ok: false,
      cause: `redirect_uris must contain at most ${REDIRECT_URIS_MAX_ENTRIES} entries`,
    };
  }
  const uris: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return { ok: false, cause: 'redirect_uris must contain only non-empty strings' };
    }
    if (entry.length > REDIRECT_URI_MAX_LENGTH) {
      return {
        ok: false,
        cause: `each redirect_uri must be at most ${REDIRECT_URI_MAX_LENGTH} characters`,
      };
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      return {
        ok: false,
        cause: `redirect_uri "${entry}" is not a valid absolute URL`,
      };
    }
    // The `!parsed.host` check rejects `javascript:`, `data:`, and
    // `file:` URLs — they parse successfully but have an empty host.
    // This is the protocol-injection defense for the OAuth callback
    // surface; a regression test pins it.
    if (!parsed.protocol || !parsed.host) {
      return {
        ok: false,
        cause: `redirect_uri "${entry}" must include scheme + authority`,
      };
    }
    if (parsed.hash.length > 0) {
      return {
        ok: false,
        cause: `redirect_uri "${entry}" must not contain a fragment`,
      };
    }
    uris.push(entry);
  }
  return { ok: true, uris };
}

/** Length cap for the optional `client_name` field. */
const CLIENT_NAME_MAX_LENGTH = 200;

/** #156: longest `client_name` an operator log line carries. */
const LOGGED_CLIENT_NAME_MAX_LENGTH = 80;

/**
 * #156: the attacker-controlled DCR `client_name`, made safe for a log line.
 * Control characters and Unicode line/paragraph separators are stripped
 * BEFORE truncating, so a name carrying a newline cannot forge a second
 * log line and the cap measures visible characters.
 */
function loggableClientName(name: string): string {
  return name.replace(/[\p{Cc}\u2028\u2029]/gu, '').slice(0, LOGGED_CLIENT_NAME_MAX_LENGTH);
}

/**
 * #156: one operator log line for a completed OAuth event, in the
 * `[prefix] event, payload-object` shape `mcpLog` uses. Callers pass public
 * identifiers only: never a code, its hash, a PKCE challenge, `state` or a
 * redirect URI.
 */
function logOAuthEvent(event: 'dcr_registered' | 'authcode_minted', payload: Record<string, string>): void {
  console.log(`[oauth] ${event}`, payload);
}

/**
 * RFC 7591 §3 — DCR registration handler. The endpoint is
 * unauthenticated by RFC; abuse is bounded by the two rate limiters
 * mounted in front of it (`buildDcrPerIpRateLimit` +
 * `buildDcrDailyCapRateLimit`).
 *
 * On valid input → 201 + persisted `OAuthClient` row + the RFC 7591
 * client information response. On any validation failure → 400 +
 * `{ error: 'invalid_redirect_uri', error_description }` per
 * RFC 7591 §3.2.2. We deliberately do NOT redirect on failure (the
 * caller hasn't proved it owns the redirect_uri).
 */
export async function handleClientRegistration(
  req: Request,
  res: Response,
): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;

  const validation = validateRedirectUris(body.redirect_uris);
  if (!validation.ok) {
    res.status(400).json({
      error: 'invalid_redirect_uri',
      error_description: validation.cause,
    });
    return;
  }

  // client_name is optional per RFC 7591 §2. Cap length to avoid
  // unbounded writes; fall back to a stable placeholder so the
  // persisted row is always usable downstream (consent screen
  // renders client.clientName).
  const rawName = body.client_name;
  const clientName =
    typeof rawName === 'string' && rawName.length > 0
      ? rawName.slice(0, CLIENT_NAME_MAX_LENGTH)
      : 'Unnamed MCP Client';

  // 16 bytes / 128 bits / 32 hex chars per data-model.md OAuthClient
  // docstring. The `dcr_` prefix distinguishes DCR-minted clients
  // from seeded fixtures (e.g., `'test'`).
  const clientId = `dcr_${randomBytes(16).toString('hex')}`;
  const issuedAt = Math.floor(Date.now() / 1000);

  // Express 4 does NOT auto-forward rejected async-handler promises
  // to its error middleware, so an unhandled DB failure (Prisma
  // timeout, connection exhaustion, constraint regression in a
  // future migration) would surface as `unhandledRejection` and —
  // since Node 15 — crash the process. That turns a DB blip into a
  // remote-attacker-controlled DOS for an unauthenticated endpoint.
  // Catch + 500 keeps the failure mode local to the request.
  try {
    await db.oAuthClient.create({
      data: {
        clientId,
        clientName,
        redirectUris: validation.uris,
        // #155: an unused client becomes collectable; redemptions extend it.
        expiresAt: oauthClientExpiresAt(),
      },
    });
  } catch (err) {
    // Don't echo the DB error message back — it may name internal
    // identifiers or constraints. `server_error` is RFC 7591 §3.2.2's
    // catch-all error code.
    respondOAuthServerError(res, 'Failed to persist registration', err);
    return;
  }

  logOAuthEvent('dcr_registered', { client_id: clientId, client_name: loggableClientName(clientName), ip: req.ip ?? '' });
  res.status(201).json({
    client_id: clientId,
    client_name: clientName,
    redirect_uris: validation.uris,
    // We only support public-client / PKCE-only flows; echo the EF-002
    // declaration back so clients don't have to re-parse AS metadata.
    token_endpoint_auth_method: 'none',
    client_id_issued_at: issuedAt,
  });
}

// ── Rate-limit middleware factories (FR-019 / R-2) ───────────────────
//
// Multi-worker note: express-rate-limit defaults to an in-process
// `MemoryStore`. In a pm2-cluster or k8s-replicas deployment, each
// worker holds its own counter — effective burst becomes
// `10 × workers/min/IP` rather than the documented 10/min/IP. That's
// acceptable for Phase 2B (the limit exists to stop accidental DOS,
// not to enforce a hard quota). If we ever need a true cluster-wide
// ceiling, swap to a Redis store via `rate-limit-redis`.

/**
 * Body shape returned by both rate-limit middlewares on exceedance.
 * Spec contract allows either an empty body or `{ error: 'rate_limit_exceeded' }`;
 * we emit the explicit shape so clients can disambiguate.
 */
const RATE_LIMITED_BODY = { error: 'rate_limit_exceeded' };

/**
 * Per-IP burst limiter — 10 req/IP/min. Catches the typical accidental
 * DOS shape (client retries every ~100ms after a failure).
 * `Retry-After` is emitted by express-rate-limit via
 * `standardHeaders: 'draft-7'` and is bounded above by `windowMs / 1000`.
 */
export function buildDcrPerIpRateLimit() {
  return rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: RATE_LIMITED_BODY,
  });
}

/**
 * Per-IP daily quota — 100 req/IP/24h. Second tier behind the burst
 * limit; catches slow-and-steady abuse that stays under 10/min.
 * `Retry-After` is bounded above by `86_400` seconds.
 */
export function buildDcrDailyCapRateLimit() {
  return rateLimit({
    windowMs: 86_400_000,
    limit: 100,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: RATE_LIMITED_BODY,
  });
}

// ── /oauth/authorize (FR-011 / FR-012 / FR-014) ──────────────────────

/**
 * HTML-escape a value for safe insertion into the consent template.
 * Every consent-template substitution flows through this — there are
 * no raw-insertion points in `consent.template.ts`.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface ConsentParams {
  clientName: string;
  oauthScopes: readonly OAuthScope[];
  resource: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state: string;
  csrfToken: string;
  grantProof: string;
  codeDelivery?: CodeDelivery;
  /** The signed-in account the grant will bind to (#1716), from the user the server resolved, never from the request. */
  account: ConsentAccount;
  /** #6772: the `login_provider` the request named (allow-listed), or null; only the switch form carries it. */
  loginProvider?: string | null;
}

/**
 * #6772 — the switch form's fields that the authorize query carries only sometimes: `login_provider` when the request
 * named one, `code_delivery` when it asked for the page. Spliced into the template before `renderTemplate`, so the
 * values are escaped like every other; a page without them carries no such field (the #5125 and #5508 pins: a request
 * that did not ask for the code page has no `code_delivery` anywhere on the page).
 */
const SWITCH_FIELDS_PLACEHOLDER = '{{switchOptionalFields}}';
if (!CONSENT_TEMPLATE.includes(SWITCH_FIELDS_PLACEHOLDER)) throw new Error('consent template: the switch form lost its optional fields');
function switchOptionalFields(params: ConsentParams): string {
  return [
    ...(params.loginProvider ? ['<input type="hidden" name="login_provider" value="{{loginProvider}}">'] : []),
    ...(params.codeDelivery === 'page' ? ['<input type="hidden" name="code_delivery" value="page">'] : []),
  ].join('\n      ');
}

/**
 * #8250 — the person's own choice on the consent page: "I'm on another computer". A checkbox outside the grant (the
 * grant proof covers what the application asked for, not where the person is), posted as `another_computer=1`. Shown
 * only when the request did not already ask for the code page; never decided from the redirect address or anything
 * else about the client's host (hrn:node:hadronmemory.com:specs:cor:aut:030:01, option 2 of the #8250 FIT).
 */
const ANOTHER_COMPUTER_PLACEHOLDER = '{{anotherComputerOption}}';
if (!CONSENT_TEMPLATE.includes(ANOTHER_COMPUTER_PLACEHOLDER)) throw new Error('consent template: the "another computer" choice lost its place');
const ANOTHER_COMPUTER_OPTION = `<div class="another-computer">
      <label for="another-computer"><input type="checkbox" id="another-computer" name="another_computer" value="1" form="consent-decision" aria-describedby="another-computer-help">I’m on another computer</label>
      <p class="helper" id="another-computer-help">Check this if the application is not running on the computer you are using now. The next page shows an address to copy into the application.</p>
    </div>`;

/** The viewer's own handle and email (cor:acl:070:01: a person always sees their own record). */
export interface ConsentAccount {
  handle: string;
  email: string | null;
}

/** #1716: "@handle (email)", or "@handle" with no email. */
function accountLabel(account: ConsentAccount): string {
  return account.email ? `@${account.handle} (${account.email})` : `@${account.handle}`;
}

/**
 * #5125 — how an approved code reaches the client: the redirect (the default), or a page that shows it for the user to
 * carry to a client on another device. Chosen only by the authorize request's `code_delivery` parameter, never inferred
 * (hrn:node:hadronmemory.com:specs:cor:aut:030:01).
 */
type CodeDelivery = 'redirect' | 'page';

/** `page` asks for the code page; absent or empty is the redirect; anything else (a repeat included) is null: refuse. */
function parseCodeDelivery(value: unknown): CodeDelivery | null {
  if (value === undefined || value === '') return 'redirect';
  return value === 'page' ? 'page' : null;
}

const CONSENT_STATE_FIELD = '<input type="hidden" name="state"                 value="{{state}}">';
if (!CONSENT_TEMPLATE.includes(CONSENT_STATE_FIELD)) throw new Error('consent template: the state field moved; code_delivery has no place in the form');
const CODE_PAGE_CONSENT_TEMPLATE = CONSENT_TEMPLATE.replace(
  CONSENT_STATE_FIELD,
  `${CONSENT_STATE_FIELD}\n      <input type="hidden" name="code_delivery"         value="page">`,
);

/**
 * #5508: the consent page for an approval that will redirect to a loopback address (`isLoopbackRedirect`) adds one
 * guidance line under "Returns to:", for a browser on another computer that cannot reach the client's listener. Fixed
 * text, no placeholder, so no request value reaches it; the form is untouched. A request that asked for the code page
 * gets no line: it has no redirect. Chosen from the registered redirect address alone, never from anything inferred
 * about the client's host (hrn:node:hadronmemory.com:specs:cor:aut:030:01). Wording is tunable, as the consent
 * screen's is.
 */
const CONSENT_RETURNS_TO_LINE = '<p>Returns to: <code>{{redirectAnchor}}</code></p>';
if (!CONSENT_TEMPLATE.includes(CONSENT_RETURNS_TO_LINE)) throw new Error('consent template: the "Returns to" line moved; the loopback guidance has no place');
const LOOPBACK_CONSENT_TEMPLATE = CONSENT_TEMPLATE.replace(
  CONSENT_RETURNS_TO_LINE,
  `${CONSENT_RETURNS_TO_LINE}
    <p class="hint" id="loopback-guidance">This address is on the computer the application runs on. If the next page says the site can’t be reached, the application is on another computer: copy the full address from this browser’s address bar and paste it into the application if it asks for one. For the Amalit CLI, run <code>amalit auth login --no-browser</code> there instead; it shows a code to type in.</p>`,
);

/**
 * Substitute `{{placeholder}}` values into a server-hosted HTML
 * template. ALL values are HTML-escaped before substitution — none of
 * the templates has a raw-insertion point, and several values are
 * attacker-influenced (DCR-supplied `clientName`, caller-supplied
 * `resource`, form-supplied `email`), so escaping here is load-bearing
 * for the XSS posture.
 */
export function renderTemplate(template: string, params: Record<string, string>): string {
  // One pass over the template (#1716): a value that holds `{{other}}` is never substituted again, whatever the key
  // order, so no value can pull another value into its own place. A placeholder with no value stays as written.
  // amalit-server#8950: the brand header and name come from the deployment's setting (`brandName.ts`), escaped like every value.
  const values: Record<string, string> = { brandName: brandName(), ...params };
  return withBrandHeader(template).replace(/\{\{(\w+)\}\}/g, (whole, key: string) =>
    Object.prototype.hasOwnProperty.call(values, key) ? escapeHtml(values[key] ?? '') : whole);
}

/** Render the consent HTML (spec 025 Phase 2C). */
export function renderConsent(params: ConsentParams): string {
  const scope = params.oauthScopes.join(' ');
  const accountGrant = params.oauthScopes.includes('account');
  const template = params.codeDelivery === 'page'
    ? CODE_PAGE_CONSENT_TEMPLATE
    : isLoopbackRedirect(params.redirectUri) ? LOOPBACK_CONSENT_TEMPLATE : CONSENT_TEMPLATE;
  // A function replacement (#7201): nothing in the fragment is read as a replacement pattern.
  const withChoice = template.replace(ANOTHER_COMPUTER_PLACEHOLDER, () => (params.codeDelivery === 'page' ? '' : ANOTHER_COMPUTER_OPTION));
  return renderTemplate(withChoice.replace(SWITCH_FIELDS_PLACEHOLDER, () => switchOptionalFields(params)), {
    loginProvider: params.loginProvider ?? '',
    account: accountLabel(params.account),
    clientName: params.clientName,
    scope,
    resource: params.resource,
    clientId: params.clientId,
    redirectUri: params.redirectUri,
    redirectAnchor: redirectAnchor(params.redirectUri),
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    state: params.state,
    csrfToken: params.csrfToken,
    grantProof: params.grantProof,
    grantHeading: accountGrant
      ? 'This token has the same account access you do.'
      : `This token is limited to ${brandName()}'s MCP interface.`,
    grantBody: accountGrant
      ? `It can read and change everything in your ${brandName()} account through every interface, and it can create further API keys of its own.`
      : `${brandName()} will refuse this token at GraphQL and other account interfaces. It cannot create further API keys.`,
    grantSub: accountGrant
      ? 'Approve only applications you trust with your whole account. Revoking this token also revokes keys created with it and their descendants. Historical keys with no recorded parent are not included.'
      : `Approve only if you want this application to use ${brandName()}'s MCP tools on your behalf.`,
  });
}

/**
 * Resolve the CSRF HMAC secret. **Fail-loud** in production when
 * neither `CSRF_SECRET` nor `JWT_SECRET` is set — the original
 * `|| 'dev-only-…'` fallback silently flowed into prod if the
 * JWT boot-policy check ever changed or was bypassed. The dev
 * secret must be unreachable in any deployment where real users
 * are reaching the consent flow.
 *
 * Test and local dev fall back to a fixed dev secret; CI sets
 * `NODE_ENV !== 'production'`.
 */
function resolveCsrfSecret(): string {
  const secret = process.env.CSRF_SECRET || process.env.JWT_SECRET;
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'CSRF_SECRET (or JWT_SECRET fallback) is required in production for /oauth/authorize',
    );
  }
  return 'dev-only-csrf-secret-not-for-production';
}

interface ConsentGrant {
  csrfToken: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  oauthScopes: readonly OAuthScope[];
  state: string;
  codeDelivery: CodeDelivery;
}

/**
 * Bind the approval POST to the exact grant rendered on the consent page.
 * CSRF proves the POST came from the signed-in browser; this separate HMAC
 * prevents that browser (or injected form data) from exchanging one valid
 * displayed grant for another supported grant such as `account`.
 */
function createConsentGrantProof(grant: ConsentGrant): string {
  const payload = JSON.stringify([
    grant.csrfToken,
    grant.clientId,
    grant.redirectUri,
    grant.resource,
    grant.codeChallenge,
    grant.codeChallengeMethod,
    grant.oauthScopes,
    grant.state,
    // Only when asked for, so a form rendered by the previous image still verifies during a deploy.
    ...(grant.codeDelivery === 'page' ? ['page'] : []),
  ]);
  return createHmac('sha256', resolveCsrfSecret()).update(payload).digest('base64url');
}

function hasValidConsentGrantProof(grant: ConsentGrant, candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const expected = Buffer.from(createConsentGrantProof(grant));
  const supplied = Buffer.from(candidate);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

const CSRF_COOKIE = '_amalit_csrf';

/**
 * Build the `csrf-csrf` Double-Submit-Cookie protection utilities for
 * `POST /oauth/authorize`. Per REV-1 / FR-014.
 *
 * Bound to the signed-in user via `getSessionIdentifier` (reads the
 * `amalit_token` JWT's `sub`). `decodeJwt` is used (NOT `verifyJwt`)
 * because csrf-csrf's hook is synchronous; this is safe because
 * (a) the session id is only an HMAC input — it does NOT grant
 * authorization, and (b) the handler verifies the JWT properly
 * after CSRF passes. The actual access check is enforced by the
 * handler's own `getUserIdFromCookie`, which DOES verify.
 *
 * The token is read from the form body (`_csrf` field) rather than
 * the default `X-CSRF-Token` header — that's the only way the
 * consent form (a plain HTML POST) can submit it.
 *
 * Cookie config:
 *   - `httpOnly: true` — the cookie carries the second half of the
 *     double-submit; not readable from JS so XSS can't forge it.
 *   - `secure` in production, `sameSite: 'lax'` so the cookie does
 *     survive the same-origin POST from the consent form.
 *   - `path: '/'` so the cookie covers the entire AS surface (the
 *     POST endpoint is at /oauth/authorize, set during the GET at
 *     the same path; lax sameSite alone isn't enough scope-wise).
 */
export function buildAuthorizeCsrfProtection(): DoubleCsrfUtilities {
  const secret = resolveCsrfSecret();
  const cookieOptions = {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/',
  };
  const csrf = doubleCsrf({
    getSecret: () => secret,
    getSessionIdentifier: (req) => {
      const token = readRenamedParsedCookie(req, AUTH_COOKIE_NAME);
      if (typeof token !== 'string' || token.length === 0) return 'anonymous';
      try {
        const payload = decodeJwt(token);
        return typeof payload.sub === 'string' ? payload.sub : 'anonymous';
      } catch {
        return 'anonymous';
      }
    },
    cookieName: CSRF_COOKIE,
    cookieOptions,
    getCsrfTokenFromRequest: (req) => {
      const body = req.body as Record<string, unknown> | undefined;
      const v = body?._csrf;
      return typeof v === 'string' ? v : '';
    },
  });
  // #4534: the library reads `req.cookies[CSRF_COOKIE]` itself, so a browser that still holds only the former cookie (a
  // consent page opened before the rename) has it put under the current name first, by the one lookup.
  // The three functions that read the cookie below do it (`generateCsrfToken`, `doubleCsrfProtection`, `validateRequest`), so a caller
  // that checks a request by hand gets the answer the middleware gives (#7745 F4).
  const adoptFormerCookie = (req: Request) => {
    const value = readRenamedParsedCookie(req, CSRF_COOKIE);
    if (value !== undefined) (req.cookies as Record<string, unknown>)[CSRF_COOKIE] = value;
  };
  return {
    ...csrf,
    generateCsrfToken: (req, res, options) => {
      adoptFormerCookie(req);
      const token = csrf.generateCsrfToken(req, res, options);
      expireFormerCookie(res, CSRF_COOKIE, cookieOptions);
      return token;
    },
    doubleCsrfProtection: (req, res, next) => {
      adoptFormerCookie(req);
      csrf.doubleCsrfProtection(req, res, next);
    },
    validateRequest: (req) => {
      adoptFormerCookie(req);
      return csrf.validateRequest(req);
    },
  };
}

/**
 * Extract the signed-in user's id from the `amalit_token` cookie.
 * Returns `null` for "not signed in or invalid token" — the caller
 * treats both as anonymous (which under Option-C means redirecting
 * to the selected first-party login provider).
 */
async function getUserIdFromCookie(req: Request): Promise<string | null> {
  return (await getSessionFromCookie(req))?.userId ?? null;
}

/**
 * The signed-in user and, for a factor-protected sign-in (#1897), its root. `verifyAuthenticatedJwt`
 * has already refused an ended or absent sign-in, so a returned `signInId` was live at this read; the
 * issuing transaction rechecks it under the user authority anchor.
 */
async function getSessionFromCookie(req: Request): Promise<{ userId: string; signInId: string | null; accessEpoch: number } | null> {
  const token = readRenamedParsedCookie(req, AUTH_COOKIE_NAME);
  if (typeof token !== 'string' || token.length === 0) return null;
  let session: { userId: string; signInId: string | null; accessEpoch: number };
  let payload: AmalitJwtPayload;
  try {
    payload = await verifyAuthenticatedJwt(token, db);
    // Admin impersonation: an impersonation token must never authenticate the
    // OAuth consent screen (it could mint long-lived credentials as the
    // target). Treat it as anonymous.
    if (payload.imp) return null;
    if (typeof payload.sub !== 'string') return null;
    session = { userId: payload.sub, signInId: payload.sid ?? null, accessEpoch: accessEpochOf(payload) };
  } catch {
    return null;
  }
  // #5540: account liveness is live authority, as in `resolveJwt` (#662) and `GET /auth/me`: a soft-deleted user's
  // still-unexpired cookie is no user here. `deleteUser` does not end sign-ins, and a legacy cookie with no `sid` gets
  // no sign-in check at all, so nothing above covers it. Outside the try so a database failure surfaces instead of
  // reading as "not signed in" (pinned, #5585 item 1). The id is unique, so `findUnique`; the mint re-reads this under
  // `FOR SHARE` (#5585 item 2), because a deletion can commit between this read and the issue.
  const live = await db.user.findUnique({
    where: { id: session.userId }, select: { id: true, deletedAt: true, registrySuspendedAt: true, localSuspendedAt: true, accessEpoch: true },
  });
  if (!live || live.deletedAt !== null) return null;
  // amalit-server#9637 (End access): a cookie signed before the access was ended is no sign-in (the same row, no query added).
  if (signInTokenEnded(payload, live)) return null;
  // amalit-server#9623: a suspended person is refused the consent page and its approval, never read as signed out (which
  // would only bounce them to a sign-in that is refused too). Same row, so no query is added.
  if (isSuspendedHere(live)) throw new AccountSuspended();
  return session;
}

/**
 * #5097 (cor:api:010:01): is the signed-in user BILLING-only? Such a user may not authorize an OAuth client (consent
 * would mint a long-lived credential), so both consent legs answer `access_denied` and mint nothing. Judged on the
 * stored row, never the cookie JWT's role claim, so a role change takes effect on the next request.
 */
async function isBillingOnlyUser(userId: string): Promise<boolean> {
  const user = await db.user.findFirst({ where: { id: userId, deletedAt: null }, select: { roles: true } });
  return isBillingOnlyPrincipal({ userId, roles: user?.roles });
}

/**
 * Build a redirect URL by setting OAuth-reserved query params on a
 * base. Handles the case where the base already has a query string
 * (the registered redirect_uri can legitimately include one, e.g.
 * `https://app.example.com/cb?env=prod`).
 *
 * Uses `searchParams.set` (NOT `append`) — the OAuth-reserved keys
 * `code`, `error`, `state`, `error_description` are authoritative
 * from THIS response. If the registered URI carries a pre-existing
 * `?code=fixed`, that's a client-side mistake at best and a fixation
 * attack at worst; either way our response is the source of truth.
 * `set` overwrites any pre-existing value for the same key, so a
 * tampered `?code=…` registered URI can't end up with two `code`
 * params in the final redirect (RFC 6749 §3.1.2 doesn't prohibit
 * registered URIs with query strings; client parsing of duplicate
 * `code` is undefined).
 *
 * Empty / null / undefined values are skipped so we don't emit
 * `…?error=invalid_request&state=` (RFC 6749 §4.1.2 makes the
 * `state` echo optional when the caller didn't send one).
 */
function buildRedirectWithParams(
  base: string,
  params: Record<string, string | undefined | null>,
): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

/**
 * Post-client-validation error redirect. Used for any /authorize
 * request shape error where we've ALREADY verified that
 * `client_id` + `redirect_uri` are legitimate, so it's safe to
 * redirect to the caller's URL with an OAuth-spec error parameter.
 */
function redirectWithOAuthError(
  res: Response,
  redirectUri: string,
  error: string,
  state: string | undefined,
): void {
  const url = buildRedirectWithParams(redirectUri, { error, state });
  res.redirect(302, url);
}

interface ValidatedClient {
  clientId: string;
  clientName: string;
  redirectUri: string;
}

/**
 * Pre-redirect validation. Per FR-011: if `client_id` is unknown OR
 * `redirect_uri` is not in the client's allow-list, respond `400`
 * with JSON — do NOT redirect (the caller hasn't proved redirect_uri
 * ownership, so any redirect at this point is an open-redirect vector).
 *
 * Returns the validated tuple on success; on failure, writes the
 * 400 response and returns `null` so the caller short-circuits.
 */
async function validateClientAndRedirectUri(
  res: Response,
  rawClientId: unknown,
  rawRedirectUri: unknown,
): Promise<ValidatedClient | null> {
  const found = await lookupClientAndRedirectUri(rawClientId, rawRedirectUri);
  if ('error' in found) {
    res.status(400).json({ error: found.error, error_description: found.description });
    return null;
  }
  return found;
}

/**
 * The check of {@link validateClientAndRedirectUri} without the response, for a caller that must not answer with it
 * (#6772: the "start again" link on a stale form is shown only when the form's client and redirect URI still validate).
 */
async function lookupClientAndRedirectUri(
  rawClientId: unknown,
  rawRedirectUri: unknown,
): Promise<ValidatedClient | { error: 'invalid_client' | 'invalid_redirect_uri'; description: string }> {
  if (typeof rawClientId !== 'string' || rawClientId.length === 0) {
    return { error: 'invalid_client', description: 'client_id is required' };
  }
  if (typeof rawRedirectUri !== 'string' || rawRedirectUri.length === 0) {
    return { error: 'invalid_redirect_uri', description: 'redirect_uri is required' };
  }
  const client = await db.oAuthClient.findUnique({
    where: { clientId: rawClientId },
  });
  if (!isLiveOAuthClient(client)) {
    return { error: 'invalid_client', description: 'client_id is unknown' };
  }
  if (!client.redirectUris.includes(rawRedirectUri)) {
    return { error: 'invalid_redirect_uri', description: 'redirect_uri is not registered for this client' };
  }
  return {
    clientId: client.clientId,
    clientName: client.clientName,
    redirectUri: rawRedirectUri,
  };
}

/**
 * v1 caps on the variable-size /authorize params.
 *
 * #3764: `state` is the client's opaque value and RFC 6749 §4.1.2 requires it returned unchanged, so a long one is
 * ACCEPTED and echoed byte for byte, never dropped. The bound is only a request-size limit: 4096 characters, eight
 * times the old 512 and far above any state a real client sends (a CSRF nonce or a signed blob), small enough that the
 * value still rides the consent form, the sign-in `return_to` and the redirect without nearing a header limit (for a
 * typical base64url state; a state made only of reserved characters percent-encodes to about 3x). Above
 * it the request is refused with `invalid_request`, NO code, and the error redirect echoes the supplied state exactly
 * (§4.1.2.1). The corpus fixes no number (cor:aut:030:01 states the round-trip guarantee only).
 */
export const STATE_MAX_LENGTH = 4096;
/**
 * PKCE S256 challenges are base64url-encoded SHA-256 outputs:
 * exactly 43 chars without padding. RFC 7636 §4.2 mandates a
 * 43–128 char range and the `[A-Z][a-z][0-9]-._~` charset
 * ("base64url + unreserved"). Rejecting at the gate is fail-fast
 * — the /token PKCE verifier would also reject a malformed
 * challenge, but doing it here means consent never renders for
 * a bad challenge.
 */
const CODE_CHALLENGE_MIN_LENGTH = 43;
const CODE_CHALLENGE_MAX_LENGTH = 128;
const CODE_CHALLENGE_CHARSET = /^[A-Za-z0-9\-._~]+$/;
const RESOURCE_MAX_LENGTH = 2048;
const OAUTH_SCOPE_SET = new Set<string>(SUPPORTED_OAUTH_SCOPES);

type ParsedOAuthScopes =
  | { ok: true; scopes: OAuthScope[] }
  | { ok: false; error: 'invalid_request' | 'invalid_scope' };

/**
 * Parse the RFC 6749 space-delimited OAuth scope parameter. Omission keeps the
 * long-standing `mcp` default; supported combinations are deduplicated and
 * stored in canonical metadata order so consent, AuthCode, and token response
 * cannot drift. A non-string/repeated value is malformed; an unknown token is
 * a well-formed but unsupported scope request.
 */
function parseRequestedOAuthScopes(value: unknown): ParsedOAuthScopes {
  if (value === undefined || value === '') return { ok: true, scopes: ['mcp'] };
  if (typeof value !== 'string') return { ok: false, error: 'invalid_request' };
  const requested = value.trim().split(/ +/);
  if (requested.length === 0 || requested.some((scope) => !OAUTH_SCOPE_SET.has(scope))) {
    return { ok: false, error: 'invalid_scope' };
  }
  const requestedSet = new Set(requested);
  return {
    ok: true,
    scopes: SUPPORTED_OAUTH_SCOPES.filter((scope) => requestedSet.has(scope)),
  };
}

function validatedStoredOAuthScopes(scopes: readonly string[]): OAuthScope[] | null {
  if (scopes.length === 0 || scopes.some((scope) => !OAUTH_SCOPE_SET.has(scope))) return null;
  const scopeSet = new Set(scopes);
  return SUPPORTED_OAUTH_SCOPES.filter((scope) => scopeSet.has(scope));
}

// 'apple' joined for App Store guideline 4.8 (#794): apps offering
// third-party login must offer Sign in with Apple. /auth/apple implements
// the same Option-C return_to round-trip as github/google (its callback is
// a form POST, but return_to rides the pending-state entry, not the URL).
// Requires the APPLE_* env quad in the deployment, else /auth/apple 503s.
// 'email' joined for #804: the non-OAuth magic-link sign-in (hadron-ios's
// password-less leg). Unlike the redirect providers, the unauthenticated
// email leg renders a server-hosted email-entry page (see
// buildHandleAuthorizeGet) that drives the existing Resend magic-link flow
// with return_to carrying the full authorize URL; GET /auth/email/verify
// honors that return_to by setting the amalit_token cookie and 302ing back
// here (`../api/emailSignInRoutes.ts`).
const LOGIN_PROVIDERS = new Set(['github', 'google', 'apple', 'email']);

/** True iff `v` is a valid PKCE S256 code_challenge per RFC 7636 §4.2. */
function isValidCodeChallenge(v: string): boolean {
  return (
    v.length >= CODE_CHALLENGE_MIN_LENGTH &&
    v.length <= CODE_CHALLENGE_MAX_LENGTH &&
    CODE_CHALLENGE_CHARSET.test(v)
  );
}

/** The authorize request's shape once the client, the redirect URI, the state and the provider are known good. */
interface AuthorizeShape {
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  oauthScopes: OAuthScope[];
  codeDelivery: CodeDelivery;
}

/**
 * Step 3 of the authorize GET (the shape checks after sign-in), one copy: the GET, the switch POST (#6772) and the
 * stale-form "start again" link all judge a query by it, so they cannot drift. The first failing check names the
 * OAuth error the GET has always answered with, in the GET's order.
 */
function parseAuthorizeShape(
  q: Record<string, unknown>,
): { ok: true; shape: AuthorizeShape } | { ok: false; error: 'invalid_request' | 'invalid_scope' } {
  const responseType = typeof q.response_type === 'string' ? q.response_type : '';
  if (responseType !== 'code') return { ok: false, error: 'invalid_request' };
  const codeChallenge = typeof q.code_challenge === 'string' ? q.code_challenge : '';
  if (codeChallenge.length === 0 || !isValidCodeChallenge(codeChallenge)) return { ok: false, error: 'invalid_request' };
  const codeChallengeMethod = typeof q.code_challenge_method === 'string' ? q.code_challenge_method : '';
  if (codeChallengeMethod !== 'S256') return { ok: false, error: 'invalid_request' };
  const resource = typeof q.resource === 'string' ? q.resource : '';
  if (resource.length === 0 || resource.length > RESOURCE_MAX_LENGTH) return { ok: false, error: 'invalid_request' };
  const parsedScopes = parseRequestedOAuthScopes(q.scope);
  if (!parsedScopes.ok) return { ok: false, error: parsedScopes.error };
  const codeDelivery = parseCodeDelivery(q.code_delivery);
  if (codeDelivery === null) return { ok: false, error: 'invalid_request' };
  return { ok: true, shape: { codeChallenge, codeChallengeMethod, resource, oauthScopes: parsedScopes.scopes, codeDelivery } };
}

/**
 * #6772 — the authorize URL rebuilt from validated values only, never echoed from the request: a fixed local path,
 * the parameters in one order, `scope` in its canonical order, `state` and `login_provider` only when the request
 * carried them, `code_delivery` only when it asked for the page. It carries no switch marker, so a sign-in that
 * returns to it shows consent and never the choice page again.
 */
function authorizePathOf(v: {
  clientId: string;
  redirectUri: string;
  shape: AuthorizeShape;
  state: string;
  loginProvider: string | null;
}): string {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: v.clientId,
    redirect_uri: v.redirectUri,
    code_challenge: v.shape.codeChallenge,
    code_challenge_method: v.shape.codeChallengeMethod,
    resource: v.shape.resource,
    scope: v.shape.oauthScopes.join(' '),
  });
  if (v.state !== '') p.set('state', v.state);
  if (v.loginProvider !== null) p.set('login_provider', v.loginProvider);
  if (v.shape.codeDelivery === 'page') p.set('code_delivery', 'page');
  return `/oauth/authorize?${p}`;
}

/**
 * A named `login_provider`: absent is none (null); a value off the allow-list, empty or repeated, is `false` (refuse),
 * as the authorize GET refuses it.
 */
function parseNamedLoginProvider(value: unknown): string | null | false {
  if (value === undefined) return null;
  return typeof value === 'string' && LOGIN_PROVIDERS.has(value) ? value : false;
}

/**
 * `GET /oauth/authorize` per the contract in contracts/oauth-endpoints.md.
 * Validation order (load-bearing):
 *   1. `client_id` + `redirect_uri` — pre-redirect 400 if invalid.
 *   2. Login-provider validation, then sign-in check — Option-C bounce to
 *      /auth/<provider> with return_to; the provider named, else (#7191) the
 *      first configured of GitHub, Google, Apple, else the email page.
 *   3. Other param shape — post-client-validated → redirect with
 *      `?error=invalid_request|invalid_scope`.
 *   4. Happy path — issue CSRF token + render consent HTML.
 *
 * `generateCsrfToken` is closured-in by `buildOAuthRouter` so each
 * router instance binds to its own CSRF utilities.
 */
function buildHandleAuthorizeGet(
  csrf: DoubleCsrfUtilities,
): (req: Request, res: Response) => Promise<void> {
  return async function handleAuthorizeGet(req: Request, res: Response): Promise<void> {
    const q = req.query as Record<string, unknown>;

    // 1. Pre-redirect validation.
    const validated = await validateClientAndRedirectUri(res, q.client_id, q.redirect_uri);
    if (!validated) return;
    const { clientName, redirectUri } = validated;

    // RFC 8707 §2 allows multiple `resource` values; v1 limits to 1.
    if (Array.isArray(q.resource)) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'multiple resource values are not supported in v1',
      });
      return;
    }

    // Pre-redirect: capture state for echo (#3764). A supplied state is returned unchanged; one over the bound
    // is refused below with the supplied value echoed, never dropped with a code still issued. A non-string
    // (repeated parameter) or empty one counts as absent, as before.
    const state = typeof q.state === 'string' ? q.state : '';
    if (state.length > STATE_MAX_LENGTH) {
      redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
      return;
    }

    // The CLI can select which first-party identity provider performs the
    // browser sign-in. Omission (older CLI versions, bookmarked authorize URLs,
    // MCP connectors) picks the first CONFIGURED provider in the order GitHub,
    // Google, Apple, else email (#7191): GitHub where it is configured, as
    // before, and never a provider whose route answers 503. A provider the
    // request names is kept as named, configured or not, so an unconfigured one
    // is refused by its own route (503), never swapped for another. This is
    // deliberately an allow-list: never interpolate an arbitrary query value
    // into an auth route. Validate it after the registered redirect URI so
    // malformed requests can use the standard OAuth error redirect safely.
    const loginProvider = q.login_provider === undefined ? defaultLoginProvider() : q.login_provider;
    if (typeof loginProvider !== 'string' || !LOGIN_PROVIDERS.has(loginProvider)) {
      redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
      return;
    }

    // 2. Sign-in check. Not signed in → Option-C bounce. A suspended person (#9623) is answered 403 ACCOUNT_SUSPENDED.
    let userId: string | null;
    try {
      userId = await getUserIdFromCookie(req);
    } catch (error) {
      if (respondAccountSuspended(res, error)) return;
      throw error;
    }
    if (!userId) {
      // #168 (Holger's scoped (b) ruling): an MCP connector flow that did not
      // pick a provider gets an explanatory page instead of a silent bounce.
      // EXACT string equality on both conditions: `login_provider` omitted
      // (so the CLI's explicit/default flows stay one-click) and `resource`
      // === `${origin}/mcp` (no normalizing, case-folding or prefix match).
      // `getServerOrigin` null means no trustworthy origin: never prompt.
      if (q.login_provider === undefined && typeof q.resource === 'string') {
        const origin = getServerOrigin(req);
        if (origin !== null && q.resource === `${origin}/mcp`) {
          const returnTo = encodeURIComponent(req.originalUrl);
          // Fixed local path + the original query: never derived from the
          // request target's origin (an absolute-form request line).
          const emailUrl = `/oauth/authorize${req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '?'}&login_provider=email`;
          // #2844: the other first-party providers, offered only when the
          // deployment can actually serve them (`/auth/<provider>` answers 503
          // otherwise). The main button is the default (#7191), so it is left
          // out here. Same `return_to` as the main button; the href is a fixed
          // local path plus the encoded original URL, escaped here because
          // `providerLinks` is a pre-rendered fragment.
          const providerLinks = DEFAULT_SIGN_IN_ORDER
            // #7190: the shared check, the one /capabilities reports.
            .filter((id) => id !== loginProvider && isSignInProviderConfigured(id))
            .map((id) => `<a class="button" href="${escapeHtml(`/auth/${id}?return_to=${returnTo}`)}">Continue with ${signInProviderLabel(id)}</a>`)
            .join('\n    ');
          // #7191: with no provider configured, the default and so the main
          // button is email, and the "Use email instead" line is left out.
          const isEmail = loginProvider === 'email';
          res.type('html').send(
            renderTemplate(
              SIGNIN_PROMPT_TEMPLATE
                // Function replacements (#7201): a `$` in either fragment is never read as a replacement pattern.
                .replace('{{providerLinks}}', () => providerLinks)
                .replace('{{emailFallback}}', () => (isEmail ? '' : SIGNIN_PROMPT_EMAIL_FALLBACK)),
              {
                clientName,
                redirectAnchor: redirectAnchor(redirectUri),
                // `loginProvider` passed the LOGIN_PROVIDERS allow-list above, so the label lookup throws only for a
                // provider added there without a label (#7201): a loud failure, never "Continue with undefined".
                signInLabel: isEmail ? 'email' : signInProviderLabel(loginProvider),
                signInUrl: isEmail ? emailUrl : `/auth/${loginProvider}?return_to=${returnTo}`,
                emailUrl,
              },
            ),
          );
          return;
        }
      }
      // #804: the email leg has no provider to redirect to — render the
      // server-hosted email-entry page instead. Its form POSTs the address
      // to /oauth/authorize/email (CSRF-protected, same double-submit
      // utilities as the consent POST) with a hidden return_to carrying
      // the FULL original authorize URL, so the tapped magic link lands
      // back here with the amalit_token cookie set and the standard
      // consent + code/PKCE dance completes.
      if (loginProvider === 'email') {
        const csrfToken = csrf.generateCsrfToken(req, res);
        res.type('html').send(
          renderTemplate(EMAIL_ENTRY_TEMPLATE, {
            clientName,
            returnTo: req.originalUrl,
            csrfToken,
          }),
        );
        return;
      }
      // req.originalUrl is the path + query that hit Express
      // (e.g., `/oauth/authorize?client_id=…&state=…`). The
      // selected auth handler's `isServerLocalPath` predicate
      // accepts paths starting with `/` and not `//`, which
      // matches.
      res.redirect(
        302,
        `/auth/${loginProvider}?return_to=${encodeURIComponent(req.originalUrl)}`,
      );
      return;
    }

    // #5097: a BILLING-only user is refused consent (access_denied, no page, no code).
    if (await isBillingOnlyUser(userId)) {
      redirectWithOAuthError(res, redirectUri, 'access_denied', state);
      return;
    }

    // 3. Post-client-validation shape checks — redirect with OAuth error.
    const parsed = parseAuthorizeShape(q);
    if (!parsed.ok) {
      redirectWithOAuthError(res, redirectUri, parsed.error, state);
      return;
    }
    const { codeChallenge, codeChallengeMethod, resource, oauthScopes, codeDelivery } = parsed.shape;

    // #1716: the account the grant will bind to, read from the user resolved above, never from the request.
    const account = await db.user.findFirst({ where: { id: userId, deletedAt: null }, select: { handle: true, email: true } });
    if (!account) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Not signed in' });
      return;
    }

    // 4. Happy path — issue CSRF token and render consent HTML.
    const csrfToken = csrf.generateCsrfToken(req, res);
    const grantProof = createConsentGrantProof({
      csrfToken,
      clientId: validated.clientId,
      redirectUri,
      resource,
      codeChallenge,
      codeChallengeMethod,
      oauthScopes,
      state,
      codeDelivery,
    });
    const html = renderConsent({
      clientName,
      oauthScopes,
      resource,
      clientId: validated.clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      state,
      csrfToken,
      grantProof,
      codeDelivery,
      account,
      // #6772: the switch form carries the provider only when the request named it (it passed the allow-list above).
      loginProvider: q.login_provider === undefined ? null : loginProvider,
    });
    // The page now carries the viewer's email address: keep it out of the browser's cache, as the code page does.
    res.set('Cache-Control', 'no-store').type('html').send(html);
  };
}

/**
 * `POST /oauth/authorize` per FR-012 / FR-014. CSRF middleware has
 * already validated `_csrf` (or rejected with 403). Re-validates
 * `client_id` + `redirect_uri` (open-redirect mitigation — never
 * trust the form data alone for the redirect target).
 *
 * `decision === 'approve'` is the ONLY decision that mints an
 * AuthCode. Anything else — `'deny'`, `'yes'`, missing, malformed,
 * other Unicode — falls through to the deny path. **Fail-closed.**
 */
async function handleAuthorizePost(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;

  // 1. Auth check — same as GET. Without a signed-in user we can't
  // mint an AuthCode, but we ALSO can't safely redirect (we haven't
  // re-validated the redirect_uri yet). Treat as 401.
  // #5585 item 1: a database fault on the session read is a 500, never "not signed in" and never an unhandled rejection
  // that leaves the request hanging (the consent POST had no catch here).
  let session: Awaited<ReturnType<typeof getSessionFromCookie>>;
  try {
    session = await getSessionFromCookie(req);
  } catch (error) {
    if (respondAccountSuspended(res, error)) return; // amalit-server#9623
    respondOAuthServerError(res, 'Failed to read the session', error);
    return;
  }
  const userId = session?.userId ?? null;
  if (!userId) {
    res.status(401).json({ error: 'unauthorized', error_description: 'Not signed in' });
    return;
  }

  // 2. Re-validate client_id + redirect_uri (open-redirect mitigation).
  const validated = await validateClientAndRedirectUri(res, body.client_id, body.redirect_uri);
  if (!validated) return;
  const { clientName, redirectUri } = validated;

  // 3. RFC 8707 single-resource enforcement (v1).
  if (Array.isArray(body.resource)) {
    res.status(400).json({
      error: 'invalid_request',
      error_description: 'multiple resource values are not supported in v1',
    });
    return;
  }

  // #3764: a supplied state is never dropped on this leg either. The same bound as the authorize GET applies BEFORE
  // any echo (the deny branch below echoes without a proof check), so a forged form cannot push an unbounded value
  // into a Location header. An in-bound state that differs from the GET's fails the grant proof below.
  const state = typeof body.state === 'string' ? body.state : '';
  if (state.length > STATE_MAX_LENGTH) {
    redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
    return;
  }

  // 4. Fail-closed decision check. ONLY literal 'approve' mints, and never for a BILLING-only user (#5097).
  if (body.decision !== 'approve' || await isBillingOnlyUser(userId)) {
    redirectWithOAuthError(res, redirectUri, 'access_denied', state);
    return;
  }

  // 5. Re-validate the post-body shape. The GET handler should have
  // pre-validated these, but the form could be tampered with.
  const codeChallenge = typeof body.code_challenge === 'string' ? body.code_challenge : '';
  if (codeChallenge.length === 0 || !isValidCodeChallenge(codeChallenge)) {
    redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
    return;
  }
  const resource = typeof body.resource === 'string' ? body.resource : '';
  if (resource.length === 0 || resource.length > RESOURCE_MAX_LENGTH) {
    redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
    return;
  }
  const parsedScopes = parseRequestedOAuthScopes(body.scope);
  if (!parsedScopes.ok) {
    redirectWithOAuthError(res, redirectUri, parsedScopes.error, state);
    return;
  }
  const codeChallengeMethod =
    typeof body.code_challenge_method === 'string' ? body.code_challenge_method : '';
  if (codeChallengeMethod !== 'S256') {
    redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
    return;
  }
  const askedDelivery = parseCodeDelivery(body.code_delivery);
  if (askedDelivery === null) {
    redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
    return;
  }
  // #8250: the person's own choice on the consent page. The grant proof below covers what the request asked for
  // (`askedDelivery`); the choice only adds the page, so a request that asked for the redirect still verifies.
  const chosePage = body.another_computer === '1';
  const codeDelivery: CodeDelivery = chosePage ? 'page' : askedDelivery;
  const csrfToken = typeof body._csrf === 'string' ? body._csrf : '';
  if (
    !hasValidConsentGrantProof(
      {
        csrfToken,
        clientId: validated.clientId,
        redirectUri,
        resource,
        codeChallenge,
        codeChallengeMethod,
        oauthScopes: parsedScopes.scopes,
        state,
        codeDelivery: askedDelivery,
      },
      body.grant_proof,
    )
  ) {
    redirectWithOAuthError(res, redirectUri, 'invalid_request', state);
    return;
  }

  // 6. Mint the AuthCode.
  // Per REV-5: store SHA-256(code), never plaintext. The raw `code`
  // is handed to the client via the redirect query param exactly
  // once; we only ever look it up by hash at /token.
  // Per REV-3: resource is `String[]` — the v1 contract limits to
  // one element but the storage shape is future-proof.
  // #5125: a code for the page carries its pending-authorization handle in front, so a wrong entry has a row to count
  // against. The hash covers the whole displayed string.
  const entryHandle = codeDelivery === 'page' ? randomBytes(ENTRY_HANDLE_BYTES).toString('hex') : null;
  const secret = randomBytes(32).toString('hex'); // 64 hex / 256 bits entropy
  const rawCode = entryHandle === null ? secret : `${entryHandle}.${secret}`;
  const codeHash = createHash('sha256').update(rawCode).digest('hex');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10-minute expiry

  try {
    // #1897 / R66: the code carries its sign-in root, rechecked under the user authority anchor so
    // a cancellation cannot interleave with the issue (no code is born from an ended sign-in).
    await db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: userId }], 'shared');
      // #5585 item 2 (cor:aut:020:03: pending auth codes of a deleted account are destroyed, so none may be born): the
      // account is re-read after the anchor, under FOR SHARE. The mint either sees a committed deletion (the same 401)
      // or makes the deletion wait for it.
      const live = await tx.$queryRaw<Array<{ id: string; access_epoch: number }>>`
        SELECT id, access_epoch FROM users WHERE id = ${userId} AND deleted_at IS NULL FOR SHARE`;
      if (!live[0]) throw new SignInNotLive();
      // amalit-server#9637: the cookie's access number, judged again under the anchor. An approve
      // whose cookie read came before an End access waits here for the act and then sees its number: no code is born.
      if ((session?.accessEpoch ?? 0) < live[0].access_epoch) throw new SignInNotLive();
      if (session?.signInId) await lockLiveSignInRoot(tx, session.signInId, userId);
      await tx.authCode.create({
        data: {
          codeHash,
          clientId: validated.clientId,
          userId,
          redirectUri,
          codeChallenge,
          resource: [resource],
          oauthScopes: parsedScopes.scopes,
          expiresAt,
          createdBy: userId,
          signInId: session?.signInId ?? null,
          entryHandle,
        },
      });
    });
  } catch (error) {
    if (error instanceof SignInNotLive) {
      res.status(401).json({ error: 'unauthorized', error_description: 'Not signed in' });
      return;
    }
    // Same posture as /oauth/register: a thrown Prisma error must
    // not become an unhandled rejection. 500 is the catch-all per
    // RFC 7591 §3.2.2.
    respondOAuthServerError(res, 'Failed to issue authorization code', error);
    return;
  }

  // #156: logged only after the mint committed; the raw code never reaches a log.
  // `user` is the id's random tail: ids are UUIDv7, so the leading characters are
  // a millisecond timestamp shared by every user created in the same minute.
  logOAuthEvent('authcode_minted', { client_id: validated.clientId, user: userId.slice(-8), ip: req.ip ?? '' });

  // 7. #5125: the request asked for the code page. Nothing is sent to the redirect URI.
  if (codeDelivery === 'page') {
    // #8250: a person who chose "another computer" is shown the whole callback address (what the client's prompt takes);
    // a request that asked for the page itself keeps the bare code, as before.
    sendCodePage(res, chosePage && askedDelivery === 'redirect' ? { kind: 'address', value: buildRedirectWithParams(redirectUri, { code: rawCode, state }) } : { kind: 'code', value: rawCode }, clientName);
    return;
  }

  // Otherwise redirect with the RAW code (not the hash). Single-use; the
  // /token handler atomically claims it via updateMany-with-conditional.
  const url = buildRedirectWithParams(redirectUri, { code: rawCode, state });
  res.redirect(302, url);
}

// ── /oauth/authorize/switch (#6772 — "Not you? Switch account") ──────

/**
 * The providers whose sign-in shows its account picker when our start link asks for it (`select_account=1` on
 * `/auth/<provider>`, sent to the provider as `prompt=select_account`): GitHub and Google document it; for Apple we
 * could not confirm one, so its link asks for nothing. This is our request to the provider, not `prompt=` on our own
 * authorize endpoint, which stays out of scope (Holger's option A on #1716).
 */
const ACCOUNT_PICKER_PROVIDERS: ReadonlySet<string> = new Set(['github', 'google']);

/** The cookie options `amalit_token` is set with (`providerSignInRoutes.ts`, `emailSignInRoutes.ts`, `passkeySignInRoutes.ts`, the email leg below). */
function authCookieClearOptions() {
  return { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/' };
}

/**
 * The authorize query a switch or stale form carries, judged by the same checks as a fresh authorize GET (the client
 * and its registered redirect URI, one `resource`, the `state` bound, the provider allow-list, then
 * {@link parseAuthorizeShape}). Never writes a response.
 */
async function judgeAuthorizeForm(body: Record<string, unknown>): Promise<
  | { ok: true; client: ValidatedClient; path: (loginProvider?: string) => string }
  | { ok: false; client: null; error: string; description: string }
  | { ok: false; client: ValidatedClient; error: string; state: string }
> {
  const found = await lookupClientAndRedirectUri(body.client_id, body.redirect_uri);
  if ('error' in found) return { ok: false, client: null, error: found.error, description: found.description };
  const state = typeof body.state === 'string' ? body.state : '';
  const refuse = (error: string) => ({ ok: false as const, client: found, error, state });
  if (Array.isArray(body.resource)) return refuse('invalid_request');
  if (state.length > STATE_MAX_LENGTH) return refuse('invalid_request');
  const loginProvider = parseNamedLoginProvider(body.login_provider);
  if (loginProvider === false) return refuse('invalid_request');
  const parsed = parseAuthorizeShape(body);
  if (!parsed.ok) return refuse(parsed.error);
  return {
    ok: true,
    client: found,
    path: (override) => authorizePathOf({
      clientId: found.clientId, redirectUri: found.redirectUri, shape: parsed.shape, state,
      loginProvider: override ?? loginProvider,
    }),
  };
}

/**
 * `POST /oauth/authorize/switch` (#6772; hrn:node:hadronmemory.com:specs:cor:aut:030:01). CSRF middleware has already
 * validated `_csrf` against the browser's account (a stale or forged form never reaches here). Judges the whole
 * authorize query first: an invalid one is answered as the authorize GET answers it and signs nobody out. Then it
 * clears the one `amalit_token` cookie of this browser (same name, path and flags it was set with; no other cookie, no
 * key, token, sign-in or other browser is touched) and answers with the sign-in choice page: every configured provider
 * and email, even when the request named a provider or is for `/mcp`, so the person can pick another account. Each
 * link returns to the authorize URL rebuilt from the validated values, with no switch marker, so the next visit shows
 * consent again (fresh consent; nothing is approved here). Someone who stops here is signed out on this host, no code
 * is issued, and the client's login times out.
 */
async function handleAuthorizeSwitch(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  let judged: Awaited<ReturnType<typeof judgeAuthorizeForm>>;
  try {
    judged = await judgeAuthorizeForm(body);
  } catch (error) {
    // A database fault is a 500 that signs nobody out, never an unhandled rejection (as the consent POST, #5585).
    respondOAuthServerError(res, 'Failed to read the client', error);
    return;
  }
  if (!judged.ok) {
    if (judged.client === null) {
      // As the GET: no redirect before the client and its redirect URI are proved (FR-011).
      res.status(400).json({ error: judged.error, error_description: judged.description });
      return;
    }
    if (Array.isArray(body.resource)) {
      res.status(400).json({ error: 'invalid_request', error_description: 'multiple resource values are not supported in v1' });
      return;
    }
    redirectWithOAuthError(res, judged.client.redirectUri, judged.error, judged.state);
    return;
  }

  clearRenamedCookie(res, AUTH_COOKIE_NAME, authCookieClearOptions());

  const returnTo = encodeURIComponent(judged.path());
  const links = DEFAULT_SIGN_IN_ORDER
    .filter((id) => isSignInProviderConfigured(id))
    .map((id) => {
      const href = `/auth/${id}?return_to=${returnTo}${ACCOUNT_PICKER_PROVIDERS.has(id) ? '&select_account=1' : ''}`;
      return `<a class="button" href="${escapeHtml(href)}">Continue with ${escapeHtml(signInProviderLabel(id))}</a>`;
    });
  // The email page is the authorize URL itself with `login_provider` REPLACED (a second value is `invalid_request`).
  links.push(`<a class="button" href="${escapeHtml(judged.path('email'))}">Continue with email</a>`);
  res.status(200).set('Cache-Control', 'no-store').type('html').send(
    renderTemplate(
      // Function replacement (#7201); the fragment's hrefs are escaped above, and hold no `{{` (all percent-encoded).
      SWITCH_CHOICE_TEMPLATE.replace('{{choiceLinks}}', () => links.join('\n    ')),
      { clientName: judged.client.clientName, redirectAnchor: redirectAnchor(judged.client.redirectUri) },
    ),
  );
}

/**
 * #6772 — the answer to a consent or switch form that the CSRF check refused: the browser's account changed since the
 * page was shown (a switch, another tab, a back navigation) or the token is otherwise wrong. Still the #1716 refusal
 * (403, no code, no redirect, nothing cleared), now as a page that offers to start again at the authorize URL. The
 * link is rebuilt from the form's values only when they pass the authorize GET's checks; otherwise there is no link,
 * and a line tells the reader to start the sign-in again from the application (Uma's UX seat on #7508).
 * The consent form carries no `response_type`, whose only valid value is `code`, so it is assumed when absent. Any
 * other error passes on unchanged.
 */
function buildStaleFormRefusal(csrf: DoubleCsrfUtilities) {
  return function staleFormRefusal(err: unknown, req: Request, res: Response, next: NextFunction): void {
    if (err !== csrf.invalidCsrfTokenError) {
      next(err);
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    // One catch over the whole answer (Griffen F1 on #7508): a fault in the check or in the render is a 500, never an
    // unhandled rejection that leaves the request without a response.
    void (async () => {
      try {
        const judged = await judgeAuthorizeForm({ ...body, response_type: body.response_type ?? 'code' });
        const startAgain = judged.ok ? START_AGAIN_LINK : START_AGAIN_FROM_APP;
        res.status(403).set('Cache-Control', 'no-store').type('html').send(
          renderTemplate(START_AGAIN_TEMPLATE.replace('{{startAgain}}', () => startAgain), {
            startAgainUrl: judged.ok ? judged.path() : '',
          }),
        );
      } catch (error) {
        respondInternalFault(res, 'oauth.staleFormRefusal', error);
      }
    })();
  };
}

/** The code page (#5125). Its policy admits only the one copy script; the code is never stored, framed or referred. */
function sendCodePage(res: Response, shown: { kind: 'code' | 'address'; value: string }, clientName: string): void {
  const nonce = randomBytes(16).toString('base64');
  res.status(200).set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  });
  // clientName goes last: it is client-controlled, so a `{{code}}` inside it is never substituted.
  const words = shown.kind === 'address' ? CODE_PAGE_WORDS_ADDRESS : CODE_PAGE_WORDS_CODE;
  res.type('html').send(renderTemplate(CODE_PAGE_TEMPLATE, { ...words, code: shown.value, nonce, clientName }));
}

// ── /oauth/authorize/email (#804 — magic-link sign-in leg) ───────────

/**
 * Upper bound for the submitted address. RFC 5321's path limit is 320
 * octets (64 local + '@' + 255 domain); anything longer is garbage and
 * would only bloat the EmailVerificationToken row / the Resend call.
 */

/**
 * `POST /oauth/authorize/email` — the email-entry form target (#804).
 * CSRF middleware has already validated `_csrf` (or rejected with 403).
 *
 * Validation:
 *   - `email` — non-empty string ≤ 320 chars after trim. Deliberately
 *     NO existence check and no further format validation: semantics
 *     must match POST /auth/email exactly (a link is sent to ANY
 *     address; the user row is upserted at verify time), so unknown
 *     addresses are indistinguishable from known ones here.
 *   - `return_to` — the hidden field carrying the original authorize
 *     URL. Strict server-local-path predicate, same as the
 *     github/google/apple `return_to` legs (open-redirect defense: the
 *     value is echoed into the emailed verify link and later drives a
 *     redirect + cookie write).
 *
 * On success renders the "Check your email" page. The magic link's
 * verify handler (GET /auth/email/verify, `../api/emailSignInRoutes.ts`) recognizes
 * the Option-C `return_to` and completes sign-in on THIS origin.
 */
/**
 * Every no-send check for `POST /oauth/authorize/email`, as middleware that
 * runs BEFORE the shared per-recipient limiter.
 *
 * Ordering is the fix, and it is the same one `POST /auth/email` uses
 * (validateEmailSendRequest in auth/email.ts). @copilot on PR #1238: with the
 * shared limiter ahead of these checks, a caller could POST a victim's address
 * with a bad CSRF token — or an invalid `return_to`, or the demo address —
 * and spend one of that victim's five RECIPIENT slots on a request that never
 * called `sendMagicLink`. Because that budget is now shared with
 * `/auth/email`, five such requests locked the victim out of BOTH send paths.
 *
 * My own cross-path fix created that, which is the lesson worth keeping:
 * sharing a budget also shares every way of spending it, so a shared limiter
 * has to sit behind every route's no-send checks, not just the one it was
 * written for.
 *
 * Anything reaching the limiter after this WILL call `sendMagicLink`.
 */
interface AuthorizeEmailSend {
  email: string;
  returnTo: string;
}

function buildValidateAuthorizeEmailSend(csrf: DoubleCsrfUtilities) {
  return function validateAuthorizeEmailSend(req: Request, res: Response, next: NextFunction): void {
    const body = (req.body ?? {}) as Record<string, unknown>;

    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (email.length === 0 || email.length > EMAIL_MAX_LENGTH) {
      res.status(400).json({ error: 'Email is required' });
      return;
    }

    const returnTo = body.return_to;
    if (!isServerLocalPath(returnTo)) {
      res.status(400).json({
        error:
          'Invalid return_to: must be a server-local path (starts with / and not //, no protocol, no backslash, no control bytes).',
      });
      return;
    }

    // App Review demo bypass: the configured demo address gets a
    // code-entry page instead of an emailed link (see reviewDemo.ts).
    // It sends NO mail, so it must terminate here rather than downstream of
    // the recipient limiter — otherwise it spends a budget it never uses.
    if (isReviewDemoEmail(email)) {
      const csrfToken = csrf.generateCsrfToken(req, res);
      res.type('html').send(
        renderTemplate(REVIEW_CODE_TEMPLATE, { csrfToken, returnTo, email }),
      );
      return;
    }

    (req as Request & { authorizeEmailSend?: AuthorizeEmailSend }).authorizeEmailSend = {
      email,
      returnTo: returnTo as string,
    };
    next();
  };
}

function buildHandleAuthorizeEmailPost(_csrf: DoubleCsrfUtilities) {
  return async function handleAuthorizeEmailPost(req: Request, res: Response): Promise<void> {
  // Validated by buildValidateAuthorizeEmailSend above, which also answered
  // every no-send case. Reading its result rather than re-deriving it is the
  // same discipline as /auth/email: one copy of the rule, so the limiter's
  // admission set and the handler's send set cannot drift apart.
  const { email, returnTo } = (req as Request & { authorizeEmailSend: AuthorizeEmailSend })
    .authorizeEmailSend;

  try {
    // No `redirect` (that's the portal-handoff landing) and no
    // `clientStateHash` (#505 binding is impossible here by design —
    // the link opens out-of-band, possibly in a different browser; the
    // verify handler's Option-C branch mints no handoff code, so there
    // is nothing to bind — same exemption as the github/google/apple
    // Option-C legs).
    await sendMagicLink(email, db, undefined, undefined, returnTo);
  } catch (err) {
    respondInternalFault(res, 'oauth/email-entry', err);
    return;
  }

  res.type('html').send(
    renderTemplate(EMAIL_SENT_TEMPLATE, {
      email,
      expiryMinutes: String(TOKEN_EXPIRY_MINUTES),
    }),
  );
  };
}

/**
 * `POST /oauth/authorize/email/code` — the App Review demo bypass's
 * code-entry form target. CSRF-validated by middleware; rate-limited
 * counting failures (code-guessing brake). Every non-success shape —
 * bypass inactive, wrong address, wrong code, no such user — collapses
 * into ONE generic 400, so nothing is enumerable. Success mints the
 * same Option-C session the magic-link verify handler mints (cookie
 * maxAge tied to JWT exp) and 302s to the validated return_to, which
 * re-renders /oauth/authorize and completes the standard PKCE dance.
 * Signs into the EXISTING demo user only — never creates one.
 */
async function handleAuthorizeEmailCodePost(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  const returnTo = body.return_to;
  if (!isServerLocalPath(returnTo)) {
    res.status(400).json({
      error:
        'Invalid return_to: must be a server-local path (starts with / and not //, no protocol, no backslash, no control bytes).',
    });
    return;
  }

  const fail = () => res.status(400).json({ error: 'Sign-in failed' });

  // Express 4 does not catch async rejections — a transient DB/pool
  // failure here must become a 500, not an unhandled rejection.
  try {
    const user = await reviewDemoUserFor(email, code);
    if (!user) {
      fail();
      return;
    }

    // amalit-server#8929: the code is proven; a suspended account may not start a sign-in on a server that blocks.
    try {
      await assertMayStartSignIn(db, user.id);
    } catch (err) {
      if (!(err instanceof AccountSuspended)) throw err;
      res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
      return;
    }

    const jwt = await signJwt({
      sub: user.id,
      ae: user.accessEpoch,
      roles: user.roles,
      ...(user.email ? { email: user.email } : {}),
    });
    const { exp } = decodeJwt(jwt);
    const maxAge = exp ? exp * 1000 - Date.now() : 7 * 24 * 60 * 60 * 1000;
    setRenamedCookie(res, AUTH_COOKIE_NAME, jwt, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge,
      path: '/',
    });
    res.redirect(returnTo as string);
  } catch (err) {
    respondInternalFault(res, 'oauth/demo-code', err);
  }
}

// ── /oauth/token (FR-013, FR-015) ────────────────────────────────────

/**
 * Verify a PKCE S256 challenge/verifier pair per RFC 7636 §4.6.
 *
 *   challenge MUST equal base64url(sha256(verifier))
 *
 * `timingSafeEqual` defends against timing oracles on the comparison
 * step (the attacker controls `verifier`; if equality were a
 * short-circuit string compare, the attacker could byte-by-byte
 * probe the stored `challenge`).
 */
function verifyPkceS256(verifier: string, storedChallenge: string): boolean {
  const computed = createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(storedChallenge, 'utf8');
  // The length check is necessary because `timingSafeEqual` throws
  // on unequal-length inputs. It IS a mild timing oracle (an attacker
  // could distinguish "wrong length" from "right length, wrong bytes"
  // in nanoseconds) but it's not exploitable: SHA-256 base64url output
  // is ALWAYS 43 chars, and `storedChallenge` came from /authorize's
  // strict 43-char min validator (PR #157). A length mismatch here
  // means the stored value was tampered with at the DB layer, which
  // is outside the threat model this check defends against.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Defensive revocation. Per the spec Edge Cases, any non-match on a
 * looked-up AuthCode that ISN'T just "code expired" → mark the row
 * `redeemedAt = NOW()` so the same code can't be tried again with
 * a different parameter set (probing defense). The same
 * `updateMany`-with-conditional pattern as the normal redemption —
 * race-safe + idempotent + no error if the row's already redeemed.
 *
 * Errors are intentionally swallowed: this is a defense-in-depth
 * write, not a load-bearing step. The caller has already decided
 * to fail the request; a DB hiccup here shouldn't change the
 * response code.
 */
async function revokeAuthCodeByHash(codeHash: string): Promise<void> {
  try {
    await db.authCode.updateMany({
      where: { codeHash, redeemedAt: null },
      data: { redeemedAt: new Date() },
    });
  } catch {
    // Swallow — see docstring.
  }
}

/** #5125: a pending authorization dies at this many wrong entries (hrn:node:hadronmemory.com:specs:cor:aut:030:01). */
const ENTRY_FAILURE_LIMIT = 5;
const ENTRY_HANDLE_BYTES = 8;
const ENTRY_HANDLE_PREFIX = new RegExp(`^([0-9a-f]{${ENTRY_HANDLE_BYTES * 2}})\\.`);

/**
 * Count a code that matched no row against the pending authorization its handle names, if it names a live one. One
 * statement, so concurrent wrong entries each count once under the row lock; the fifth sets `redeemed_at`, which the
 * claim below re-reads under the same lock. A failure to count is the caller's error, never an uncounted refusal.
 */
async function countWrongEntry(rawCode: string): Promise<void> {
  const handle = ENTRY_HANDLE_PREFIX.exec(rawCode)?.[1];
  if (!handle) return;
  await db.$executeRaw`
    UPDATE auth_codes SET
      entry_failures = entry_failures + 1,
      redeemed_at = CASE WHEN entry_failures + 1 >= ${ENTRY_FAILURE_LIMIT}
        THEN (clock_timestamp() AT TIME ZONE 'UTC') ELSE redeemed_at END
    WHERE entry_handle = ${handle} AND redeemed_at IS NULL
      AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')`;
}

/**
 * PKCE-only verifier range per RFC 7636 §4.1: 43-128 chars, same
 * unreserved-URI charset as the challenge. Without these caps a
 * pathological client could send a multi-megabyte verifier and
 * make SHA-256 work proportional to it.
 */
const CODE_VERIFIER_MIN_LENGTH = 43;
const CODE_VERIFIER_MAX_LENGTH = 128;
const CODE_VERIFIER_CHARSET = /^[A-Za-z0-9\-._~]+$/;

function isValidCodeVerifier(v: string): boolean {
  return (
    v.length >= CODE_VERIFIER_MIN_LENGTH &&
    v.length <= CODE_VERIFIER_MAX_LENGTH &&
    CODE_VERIFIER_CHARSET.test(v)
  );
}

/**
 * `POST /oauth/token` — RFC 6749 §4.1.3 authorization-code exchange.
 *
 * Auth: none (public client; PKCE is the proof of possession).
 *
 * Validation order:
 *   0. `grant_type` MUST be `'authorization_code'` (the only one
 *      we support; refresh-token is stubbed per spec Out of Scope).
 *   1. Look up AuthCode by `sha256(code)` (REV-5: plaintext code is
 *      never stored, only its hash). Unknown / already redeemed →
 *      400 `invalid_grant`.
 *   2. Verify `client_id`, `redirect_uri`, and the single-element
 *      `resource` array element-for-element (REV-3 storage shape).
 *      Mismatch → 400 + revoke (probing defense).
 *   3. PKCE: `base64url(sha256(verifier)) === storedChallenge`,
 *      constant-time. Mismatch → 400 + revoke.
 *   4. Expiry. Past → 400 (no revoke; already irretrievable).
 *   5. Atomic claim via `updateMany({ where: { codeHash, redeemedAt:
 *      null }, data: { redeemedAt: NOW() } })`. count !== 1 →
 *      lost the race; some concurrent request just redeemed it →
 *      400 `invalid_grant`. This is the SC-005 / R-9 race guard.
 *   6. Mint a `hdr_user_*` token via the shared `mintUserApiKey`
 *      helper (FR-015 — same insert path as the GraphQL
 *      `createUserApiKey` resolver). `issuedVia: 'oauth:<clientId>'`
 *      so the audit trail names the OAuth client that owns the
 *      token.
 *   7. Respond per RFC 6749 §5.1: `access_token`, `token_type:
 *      'Bearer'`, and the approved scope set. No `expires_in` (opaque tokens
 *      are long-lived per D-2026-05-17-001). No `refresh_token`
 *      (spec Out of Scope).
 */
async function handleOAuthToken(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;

  // **Error-code privacy posture**: RFC 6749 §5.2 distinguishes
  // `invalid_request` (missing required parameter) from `invalid_grant`
  // (parameter present but credential is unknown / expired / mismatched).
  // We deliberately collapse "missing code / client_id / redirect_uri /
  // verifier" into `invalid_grant`, identical to the "present-but-
  // unknown" path. The distinction would tell an attacker which
  // branch they hit (was the credential malformed, or did it not
  // match a real row?). Uniform `invalid_grant` keeps both
  // indistinguishable. Spec-compliant clients should never
  // differentiate retry logic on error code anyway. The
  // `unsupported_grant_type` and `invalid_request` (multi-value
  // resource) codes still surface where they're useful diagnostics
  // for client developers without leaking back-end state.

  // 0. grant_type.
  if (body.grant_type !== 'authorization_code') {
    res.status(400).json({
      error: 'unsupported_grant_type',
      error_description: 'only authorization_code is supported',
    });
    return;
  }

  // 1. Look up by hash.
  const rawCode = typeof body.code === 'string' ? body.code : '';
  if (rawCode.length === 0) {
    res.status(400).json({
      error: 'invalid_grant',
      error_description: 'code is required',
    });
    return;
  }
  const codeHash = createHash('sha256').update(rawCode).digest('hex');
  const authCode = await db.authCode.findUnique({ where: { codeHash } });
  if (!authCode) {
    try {
      await countWrongEntry(rawCode);
    } catch (error) {
      respondOAuthServerError(res, 'failed to check authorization code', error);
      return;
    }
    res.status(400).json({
      error: 'invalid_grant',
      error_description: 'code is unknown',
    });
    return;
  }
  if (authCode.redeemedAt) {
    // Spec Edge Case: already-redeemed code is indistinguishable
    // from unknown to the caller (same response). The row stays
    // marked so subsequent attempts hit this branch.
    res.status(400).json({
      error: 'invalid_grant',
      error_description: 'code is unknown',
    });
    return;
  }

  // #5125: a code entered by hand gets the unknown-code answer for every refusal, so none says which check failed. A
  // redirect-delivered code keeps its own descriptions.
  const refuse = (description: string, error = 'invalid_grant') => {
    const entered = authCode.entryHandle !== null;
    res.status(400).json({
      error: entered ? 'invalid_grant' : error,
      error_description: entered ? 'code is unknown' : description,
    });
  };

  // AuthCode scopes are server-authored and immutable. Refuse a corrupt or
  // legacy-empty row rather than accidentally minting an unrestricted key.
  // The rollout migration backfills every pre-enforcement code to `account`.
  const oauthScopes = validatedStoredOAuthScopes(authCode.oauthScopes);
  if (!oauthScopes) {
    await revokeAuthCodeByHash(codeHash);
    refuse('authorization code has an invalid OAuth grant');
    return;
  }

  // 2. Bindings. Each mismatch revokes the code (probing defense).
  const submittedClientId = typeof body.client_id === 'string' ? body.client_id : '';
  if (submittedClientId !== authCode.clientId) {
    await revokeAuthCodeByHash(codeHash);
    refuse('client_id does not match the authorization code');
    return;
  }
  const submittedRedirectUri =
    typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
  if (submittedRedirectUri !== authCode.redirectUri) {
    await revokeAuthCodeByHash(codeHash);
    refuse('redirect_uri does not match the authorization code');
    return;
  }
  // resource: REV-3 stored as String[]; v1 contract is exactly 1
  // element (the same constraint as /authorize). Multi-occurrence
  // in the request → reject.
  if (Array.isArray(body.resource)) {
    await revokeAuthCodeByHash(codeHash);
    refuse('multiple resource values are not supported in v1', 'invalid_request');
    return;
  }
  const submittedResource = typeof body.resource === 'string' ? body.resource : '';
  if (
    authCode.resource.length !== 1 ||
    authCode.resource[0] !== submittedResource
  ) {
    await revokeAuthCodeByHash(codeHash);
    refuse('resource does not match the authorization code');
    return;
  }

  // 3. PKCE.
  const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
  if (codeVerifier.length === 0 || !isValidCodeVerifier(codeVerifier)) {
    await revokeAuthCodeByHash(codeHash);
    refuse('PKCE code_verifier is malformed');
    return;
  }
  if (!verifyPkceS256(codeVerifier, authCode.codeChallenge)) {
    await revokeAuthCodeByHash(codeHash);
    refuse('PKCE verification failed');
    return;
  }

  // 4. Expiry. No revoke needed — the row is already unreachable
  // by anyone via this code.
  if (authCode.expiresAt.getTime() <= Date.now()) {
    refuse('code has expired');
    return;
  }

  // 5+6. Claim the code AND mint the key in ONE transaction under the user authority anchor
  // (#1897 / R66). The claim is still the SC-005 / R-9 race guard (conditional updateMany under the
  // row lock: exactly one concurrent redeemer sees count=1). Holding the anchor across both steps is
  // what orders this against a first-passkey cancellation (`endSignInsCompletedBy`, which takes the
  // anchor exclusively): cancellation first => the root is ended, the mint refuses and the whole
  // transaction (claim included) rolls back, so no key exists; mint first => the cancellation finds
  // the key by its origin root and revokes it. There is no interval where a cancelled sign-in's code
  // yields a surviving key. A mint failure now also releases the claim instead of burning the code.
  //
  // The client lookup is inside because (a) submittedClientId was validated against the AuthCode
  // binding above and (b) claiming first stops a concurrent client-deletion double-minting. RFC 7591
  // §2 leaves clientName optional, so fall back to clientId so the label never reads
  // "OAuth: undefined".
  type TokenOutcome = { kind: 'ok'; rawKey: string } | { kind: 'lost' } | { kind: 'ended' };
  let outcome: TokenOutcome;
  try {
    outcome = await db.$transaction(async (tx): Promise<TokenOutcome> => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: authCode.userId }], 'shared');
      // Expiry is judged by the DATABASE clock at the moment the row lock is actually held
      // (Ruth P2, #2116): a cutoff bound in JS is fixed before the UPDATE waits on a competing row
      // lock, so a code that expired during that wait would still be claimed. `clock_timestamp()`
      // is the wall clock at evaluation, unlike `now()` (the transaction start).
      // Take the row lock FIRST, as its own statement: an UPDATE that waits on a lock whose holder
      // changed nothing keeps the qualification it evaluated BEFORE waiting (no recheck), so the
      // expiry test must run in a statement that starts after the lock is held.
      await tx.$queryRaw`SELECT id FROM auth_codes WHERE code_hash = ${codeHash} FOR UPDATE`;
      const claimed = await tx.$executeRaw`
        UPDATE auth_codes SET redeemed_at = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE code_hash = ${codeHash} AND redeemed_at IS NULL
          AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')`;
      // Lost the race (or the code expired while this waited on the anchor or the row).
      if (claimed !== 1) return { kind: 'lost' };
      const live = await tx.$queryRaw<Array<{ id: string; registry_suspended_at: Date | null; local_suspended_at: Date | null }>>`
        SELECT id, registry_suspended_at, local_suspended_at FROM users WHERE id = ${authCode.userId} AND deleted_at IS NULL FOR SHARE`;
      if (!live[0]) throw new Error('User not found');
      // amalit-server#9623: a code a connected client got before its person was suspended gives no key during the
      // suspension. Thrown, so the claim rolls back: the code is not used up, and still gives the key after the lift.
      if (isSuspendedHere({ registrySuspendedAt: live[0].registry_suspended_at, localSuspendedAt: live[0].local_suspended_at })) throw new AccountSuspended();
      // #155: the client row last, FOR UPDATE, after the anchor, the code and the user. A
      // soft-deleted (collected) client mints nothing; the transaction still commits, so the claim
      // stands and the answer is the lost-race one (no client-state oracle, Xabat's CHECKED Q2).
      // Holding the row is what makes that deterministic against the GC: a collection that commits
      // first is seen here, and one that comes later waits and re-checks the extended expiry below.
      await tx.$queryRaw`SELECT client_id FROM oauth_clients WHERE client_id = ${authCode.clientId} FOR UPDATE`;
      const client = await tx.oAuthClient.findUnique({ where: { clientId: authCode.clientId } });
      if (!isLiveOAuthClient(client)) return { kind: 'lost' };
      // A NULL expiry (seeded clients) never expires and stays NULL.
      await tx.oAuthClient.updateMany({
        where: { clientId: authCode.clientId, expiresAt: { not: null }, deletedAt: null },
        data: { expiresAt: oauthClientExpiresAt() },
      });
      const clientNameForLabel =
        client.clientName.length > 0 ? client.clientName : authCode.clientId;
      // Cap the label at the same length as the GraphQL resolver's user-supplied label (DCR's
      // 200-char client_name cap is only implicit); one shared constant bounds it regardless.
      const label = `OAuth: ${clientNameForLabel}`.slice(0, USER_API_KEY_LABEL_MAX_LEN);
      const minted = await mintUserApiKeyInTx(tx, {
        userId: authCode.userId,
        label,
        createdBy: authCode.userId,
        issuedVia: oauthIssuedVia(authCode.clientId),
        oauthScopes,
        originSignInId: authCode.signInId,
      });
      return { kind: 'ok', rawKey: minted.rawKey };
    });
  } catch (error) {
    if (error instanceof SignInNotLive) {
      outcome = { kind: 'ended' };
    } else if (error instanceof AccountSuspended) {
      // RFC 6749 §5.2's body, with the server's own code beside it (the CLI and the portal read `code`).
      res.status(403).json({ error: 'invalid_grant', error_description: ACCOUNT_SUSPENDED_BODY.error, code: ACCOUNT_SUSPENDED_BODY.code });
      return;
    } else {
      respondOAuthServerError(res, 'failed to issue access token', error);
      return;
    }
  }
  if (outcome.kind !== 'ok') {
    // Lost the race, or the sign-in this code descends from has ended: same answer as an unknown code.
    res.status(400).json({
      error: 'invalid_grant',
      error_description: 'code is unknown',
    });
    return;
  }
  const rawKey = outcome.rawKey;

  // 7. RFC 6749 §5.1 token response. No `expires_in` — opaque
  // tokens are long-lived per D-2026-05-17-001. No `refresh_token`
  // — out of scope.
  res.status(200).json({
    access_token: rawKey,
    token_type: 'Bearer',
    scope: oauthScopes.join(' '),
  });
}

// ── Router assembly ──────────────────────────────────────────────────

/**
 * Build the Express sub-router for the OAuth surface. Returns a fresh
 * `Router` instance with fresh rate-limit middleware AND a fresh
 * CSRF utility chain each time — production calls this exactly once
 * during `createServer()`; tests call it per-test so each test gets
 * clean rate-limit counters + cookie-bound CSRF tokens.
 *
 * Routes (paths are absolute from app root because the router is
 * mounted without a prefix in `mountOAuthRoutes`):
 *   - GET  /.well-known/oauth-protected-resource     (Phase 2A)
 *   - GET  /.well-known/oauth-authorization-server   (Phase 2A)
 *   - POST /oauth/register                            (Phase 2B)
 *   - GET  /oauth/authorize                           (Phase 2C)
 *   - POST /oauth/authorize                           (Phase 2C, CSRF-protected)
 *   - POST /oauth/authorize/switch                    (#6772, CSRF-protected: clear amalit_token, choose an account)
 *   - POST /oauth/authorize/email                     (#804, CSRF-protected + rate-limited)
 *   - POST /oauth/token                               (Phase 2D)
 */
/**
 * Both send limiters are injected by the manifest (`../module.ts`) so the OAuth and portal
 * routes share their IP and recipient stores (#560/#1239). A bare router
 * mount builds local defaults; omitting injection never disables protection.
 */
export interface OAuthRouteOptions {
  emailSendPerIpRateLimit?: RequestHandler;
  emailRecipientRateLimit?: RequestHandler;
  /** Shared with the portal's code form (`../api/emailSignInRoutes.ts`), so two doors are not two guess budgets. */
  reviewCodeRateLimit?: RequestHandler;
}

export function buildOAuthRouter(opts: OAuthRouteOptions = {}): Router {
  // #7697: a malformed BASE_URL refuses the server's start here, not at module load.
  resolveBaseUrlOverride();
  const router = Router();
  // #4675: only the authorize GET is a navigation that may get the page; the decision POST and the token endpoint never do.
  const authorizePageRate = buildAuthRateAdmission(db, { protocol: 'oauth', credential: 'cookie', form: 'page' });
  const authRate = buildAuthRateAdmission(db, { protocol: 'oauth', credential: 'cookie', form: 'json' });
  const tokenRate = buildAuthRateAdmission(db, { protocol: 'oauth', credential: 'none', form: 'json' });

  router.get('/.well-known/oauth-protected-resource', handleProtectedResourceMetadata);
  router.get('/.well-known/oauth-authorization-server', handleAuthorizationServerMetadata);

  // Middleware order matters: burst first (cheaper to reject the
  // tight-loop case), then daily quota, then handler. Both limiters
  // key on `req.ip`, which depends on `app.set('trust proxy', …)` —
  // see FR-006 and src/server.ts.
  router.post(
    '/oauth/register',
    buildDcrPerIpRateLimit(),
    buildDcrDailyCapRateLimit(),
    handleClientRegistration,
  );

  // /oauth/authorize: GET renders the consent screen (after issuing
  // a CSRF token cookie); POST processes the decision. Both depend
  // on the `cookie-parser` middleware mounted in server.ts.
  const csrf = buildAuthorizeCsrfProtection();
  router.get('/oauth/authorize', authorizePageRate, buildHandleAuthorizeGet(csrf));
  // #6772: a consent or switch form the CSRF check refuses (the account changed, a stale page) gets the "start again"
  // page instead of the bare 403; every other error passes on.
  const staleFormRefusal = buildStaleFormRefusal(csrf);
  router.post(
    '/oauth/authorize',
    authRate,
    // The consent form is application/x-www-form-urlencoded.
    // express.json (mounted globally in server.ts) does NOT parse
    // form bodies; mount urlencoded here so both the CSRF
    // middleware (reads body._csrf) and the handler see the form
    // fields.
    express.urlencoded({ extended: false }),
    csrf.doubleCsrfProtection,
    handleAuthorizePost,
    staleFormRefusal,
  );
  // #6772: "Not you? Switch account". POST only, CSRF-protected like the consent POST: a GET link could sign someone
  // out from another page, so there is no GET route.
  router.post(
    '/oauth/authorize/switch',
    authRate,
    express.urlencoded({ extended: false }),
    csrf.doubleCsrfProtection,
    handleAuthorizeSwitch,
    staleFormRefusal,
  );

  // /oauth/authorize/email (#804): parse, check CSRF, and reject every
  // no-send case BEFORE either budget. Once admitted, both limiters count the
  // send even if the client disconnects or the mail provider fails (#1239).
  // The injected per-IP and recipient instances are shared with /auth/email;
  // bare router mounts still build local defaults rather than running open.
  router.post(
    '/oauth/authorize/email',
    express.urlencoded({ extended: false }),
    csrf.doubleCsrfProtection,
    buildValidateAuthorizeEmailSend(csrf),
    opts.emailSendPerIpRateLimit ?? buildEmailSendPerIpRateLimit(),
    requireSignupBotCheck, // #2257: same placement as POST /auth/email
    opts.emailRecipientRateLimit ?? buildEmailRecipientRateLimit(),
    buildHandleAuthorizeEmailPost(csrf),
  );

  // /oauth/authorize/email/code: the App Review demo bypass's code
  // form. Its limiter counts failed guesses; the send limiters above
  // count admitted mail attempts, including provider failures and aborts.
  router.post(
    '/oauth/authorize/email/code',
    opts.reviewCodeRateLimit ?? buildReviewCodeRateLimit(),
    express.urlencoded({ extended: false }),
    csrf.doubleCsrfProtection,
    handleAuthorizeEmailCodePost,
  );

  // /oauth/token: form-encoded (RFC 6749 §4.1.3); unauthenticated
  // (public client; PKCE is the proof). No CSRF — this is a
  // machine-to-machine endpoint, not a browser-form endpoint.
  router.post(
    '/oauth/token',
    tokenRate,
    express.urlencoded({ extended: false }),
    handleOAuthToken,
  );

  return router;
}

/**
 * Mount the OAuth Authorization Server's HTTP surface on the given
 * Express app. Called by `auth`'s manifest (`../module.ts`, `routes.oauth`).
 */
export function mountOAuthRoutes(app: Express, opts: OAuthRouteOptions = {}): void {
  app.use(buildOAuthRouter(opts));
}
