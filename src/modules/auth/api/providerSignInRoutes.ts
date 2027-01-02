/**
 * Sign-in with GitHub, Google and Apple: the start route and the callback of each provider (hadron-server#6899). The
 * handlers stood in `src/composition/server.ts` and moved here unchanged; `auth`'s manifest names the mount
 * (`module.ts`, `routes.providerSignIn`) and the composition calls it where the routes stood.
 */
import crypto from 'crypto';
import * as Sentry from '@sentry/node';
import express, { type Express } from 'express';
import { decodeJwt } from 'jose';
import { db } from '../../../shared/integrations/db/client.js';
import { respondInternalFault } from '../../../shared/lib/internalFault.js';
import { setRenamedCookie } from '../../../shared/lib/renamedRequestNames.js';
import { buildAuthRateAdmission } from '../auth/authRate.js';
import { AUTH_COOKIE_NAME } from '../auth/cookieName.js';
import { verifiedLoginEvidence } from '../auth/loginEvidence.js';
import {
  buildAuthUrl,
  exchangeCode,
  fetchUser,
  checkOrgMembership,
  signJwt,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  verifyGoogleIdToken,
  resolveGoogleUser,
  buildAppleAuthUrl,
  exchangeAppleCode,
  verifyAppleIdToken,
  parseAppleUserField,
  resolveAppleUser,
} from '../auth/index.js';
import { issueLoginCode } from '../auth/authHandoff.js';
import {
  createPendingLoginState,
  claimPendingLoginState,
  type ClaimResult,
  type ClaimedLoginState,
  type LoginProvider,
  type NewPendingLogin,
} from '../auth/pendingLoginState.js';
import { mintProviderNonce, nonceExpectation, refuseUnboundNonce } from '../auth/providerNonce.js';
import { failLoginCallback, type LoginFailureReason } from '../auth/login-error.template.js';
import { AccountSuspended, assertMayStartSignIn } from '../lib/registry/signInGate.js';
import { isSignInProviderConfigured } from '../auth/signInProviders.js';
import { isServerLocalPath } from '../auth/server-local-path.js';
import { RegistryUnavailable } from '../lib/registry/registryUnavailable.js';
import { GithubAccountDeletedError, resolveGithubUser } from '../auth/userProvision.js';
import { completeCeremonyLeg } from './freshSignInRoutes.js';
import { completeLinkProofLeg } from '../lib/registry/linkProof.js';
import { completeConnectCallback } from './signInLinkRoutes.js';

/** Answers the friendly failure page (403) and returns true when the account is suspended and this server blocks; false otherwise. */
async function answerIfSuspended(res: express.Response, provider: string, userId: string): Promise<boolean> {
  try {
    await assertMayStartSignIn(db, userId);
    return false;
  } catch (err) {
    if (!(err instanceof AccountSuspended)) throw err;
    failLoginCallback(res, provider, 'account_suspended', { status: 403 });
    return true;
  }
}

export function mountProviderSignInRoutes(app: Express): void {
  // #4675: the sign-in navigations may answer a refusal with the page; the API routes never do.
  const authRate = buildAuthRateAdmission(db, { protocol: 'rest', credential: 'none', form: 'page' });

  // ---------------------------------------------------------------------------
  // GitHub OAuth
  // ---------------------------------------------------------------------------

  // Spec 025-oauth-for-mcp FR-007: the pending login state carries the OAuth
  // state-CSRF token plus an optional `returnTo` (Option-C). When
  // `returnTo` is set, the callback writes a server-domain
  // `amalit_token` cookie and redirects to `returnTo` instead of
  // bouncing the JWT through the frontend.
  //
  // The state store is DB-backed (`src/modules/auth/auth/pendingLoginState.ts`,
  // `pending_login_states`) — the former per-provider in-process Maps lost
  // every in-flight login on deploy/restart (the callback then 400d), which
  // is the failure mode behind the Apple App Review login rejection. The
  // per-provider-Map replay isolation survives as the row's `provider`
  // column; single use is an atomic delete-by-PK claim.

  /**
   * Persist a freshly minted login state or answer a 500. Returns false when
   * the response has been written — Express 4 does not catch async throws,
   * so a DB hiccup on the start route must not hang the request.
   */
  const persistStateOrFail = async (
    res: express.Response,
    state: string,
    login: NewPendingLogin,
  ): Promise<boolean> => {
    const { provider } = login;
    try {
      await createPendingLoginState(state, login);
      return true;
    } catch (err) {
      Sentry.captureException(err);
      respondInternalFault(res, `auth/${provider}/start`, err);
      return false;
    }
  };

  /**
   * Single-use atomic claim of a callback's pending state. On any failure
   * (unknown / expired / another provider's state / store error) the
   * response has been written — the friendly HTML page, since these
   * endpoints are only ever hit by browsers — and null is returned.
   */
  const claimStateOrFail = async (
    res: express.Response,
    state: string,
    provider: LoginProvider,
  ): Promise<ClaimedLoginState | null> => {
    let claim: ClaimResult;
    try {
      claim = await claimPendingLoginState(state, provider);
    } catch (err) {
      Sentry.captureException(err);
      failLoginCallback(res, provider, 'state_claim_failed', { status: 500, err });
      return null;
    }
    if (!claim.ok) {
      failLoginCallback(res, provider, claim.reason);
      return null;
    }
    return claim.pending;
  };

  app.get('/auth/github', authRate, async (req, res) => {
    // #7190: as for Google and Apple, a deployment without the GitHub OAuth App answers 503 here instead of
    // redirecting with client_id=undefined. The same check decides whether /capabilities lists `signin-github`.
    if (!isSignInProviderConfigured('github')) {
      res.status(503).json({ error: 'GitHub login is not configured on this server' });
      return;
    }

    const redirect = (req.query.redirect as string) || '/';

    // Option-C: optional `return_to` query param routes the post-
    // callback redirect through this server's domain (rather than the
    // frontend). Validated with the strict server-local-path predicate
    // — open-redirect mitigation per FR-007. The candidate is bound
    // to a local so the predicate's type-guard narrowing flows into
    // the assignment below (without the local, TS sees two separate
    // accesses of req.query.return_to and re-widens to the union).
    let returnTo: string | undefined;
    const candidate = req.query.return_to;
    if (candidate !== undefined) {
      if (!isServerLocalPath(candidate)) {
        res.status(400).json({
          error: 'Invalid return_to: must be a server-local path (starts with / and not //, no protocol, no backslash, no control bytes).',
        });
        return;
      }
      returnTo = candidate;
    }

    // #477 session-fixation binding: the portal sets an HttpOnly browser nonce
    // at login start (/auth/start/github) and forwards it here as `client_state`.
    // We carry it through the OAuth round-trip and stamp it onto the login
    // handoff code so the browser that FINISHES login must be the one that
    // STARTED it.
    const clientStateRaw = req.query.client_state;
    const clientState = typeof clientStateRaw === 'string' && clientStateRaw !== ''
      ? clientStateRaw
      : undefined;

    // The binding is MANDATORY on the portal-handoff path (Codex #504 P2): an
    // unbound login code redeems for any browser, which reopens the very
    // session-fixation vector this change closes (an attacker mints a code for
    // their own account by hitting this backend URL directly, then lures a
    // victim to /auth/callback?code=… within the TTL). Option-C (`return_to`)
    // is exempt — it sets the amalit_token cookie on this server's origin and
    // mints NO handoff code, so there is nothing to bind.
    if (!returnTo && !clientState) {
      res.status(400).json({
        error: 'client_state is required — start login via the portal (/auth/start/github), not the backend URL directly.',
      });
      return;
    }

    const state = crypto.randomBytes(16).toString('hex');
    if (!(await persistStateOrFail(res, state, { provider: 'github', data: { redirect, returnTo, clientState } }))) {
      return;
    }
    // #6772: the sign-in choice after "Switch account" asks for GitHub's account picker; nothing else does.
    res.redirect(buildAuthUrl(state, { selectAccount: req.query.select_account === '1' }));
  });

  app.get('/auth/github/callback', authRate, async (req, res) => {
    const { code, state } = req.query as { code?: string; state?: string };

    if (!code || !state) {
      failLoginCallback(res, 'github', 'state_missing');
      return;
    }

    const pending = await claimStateOrFail(res, state, 'github');
    if (!pending) return;

    // Diagnostics phase marker: which stage the try block is in, so the
    // catch can log a stable short reason code (never tokens, codes, or
    // emails) — App Review reports arrive with no client-side logs.
    let phase: LoginFailureReason = 'exchange_failed';
    try {
      // #627 / spec 048: `isNew` is derived from whether THIS callback created
      // the user row (`createdAt` on/after `startedAt`, captured before the
      // lookup). App and DB share a host clock, so the comparison is exact.
      const startedAt = Date.now();
      const ghToken = await exchangeCode(code);
      const ghUser = await fetchUser(ghToken);

      const requiredOrg = process.env.GITHUB_ORG;
      if (requiredOrg) {
        const isMember = await checkOrgMembership(ghToken, requiredOrg);
        if (!isMember) {
          console.error('[auth] github login callback failed: org_membership_denied');
          res.status(403).json({
            error: `Must be a member of the ${requiredOrg} GitHub organization`,
          });
          return;
        }
      }
      phase = 'internal_error';

      // amalit-server#8933 (S8b): the proof-only leg of accepting a link, before any user is resolved. It records GitHub's numeric id
      // and never reaches the upsert below (which claims a row by username). After the GITHUB_ORG check, so that gate covers it.
      if (pending.linkProofHash) {
        await completeLinkProofLeg(res, { provider: 'github', linkProofHash: pending.linkProofHash, accountId: String(ghUser.id) });
        return;
      }

      // #1631 PR1b: a passkey ceremony's sign-in leg. Look up by the GitHub id only: a username can be renamed
      // and re-registered by someone else, and the leg must never link or create (Ruth §10 condition 3).
      if (pending.ceremonyNonceHash) {
        // amalit-server#9061: the same browser binding may belong to a connection; its callback is never a fresh sign-in.
        if (await completeConnectCallback(req, res, {
          provider: 'github', ceremonyNonceHash: pending.ceremonyNonceHash, subject: `${ghUser.id}:${ghUser.login}`,
          label: ghUser.login,
        })) return;
        await completeCeremonyLeg(req, res, {
          provider: 'github', ceremonyNonceHash: pending.ceremonyNonceHash, requestedFor: pending.ceremonyStep ?? null,
          lookup: () => db.user.findFirst({ where: { githubId: ghUser.id, deletedAt: null }, select: { id: true } }),
        });
        return;
      }

      // #9058: the account is the one holding GitHub's numeric id; the username only claims a live row with no id
      // yet, and a login another row holds is released (resolveGithubUser has the rules). Handle is NOT NULL
      // (spec 047): a NEW GitHub user gets a legal, currently-free handle seeded from the login then the name.
      let user;
      try {
        user = await resolveGithubUser(db, ghUser);
      } catch (err) {
        if (!(err instanceof GithubAccountDeletedError)) throw err;
        failLoginCallback(res, 'github', 'account_deleted', { status: 403 });
        return;
      }

      // #627 / spec 048: no workspace is provisioned at signup (the auto-personal
      // org is retired). `isNew` is now purely an onboarding hint for the portal.
      const isNew = user.createdAt.getTime() >= startedAt;

      // Issue JWT
      // amalit-server#8929: the sign-in is proven; a suspended account may not start one on a server that blocks.
      if (await answerIfSuspended(res, 'github', user.id)) return;
      const login = await verifiedLoginEvidence(db, 'github');
      const jwt = await signJwt({
        login,
        sub: user.id,
        ae: user.accessEpoch,
        githubUsername: user.githubUsername ?? undefined,
        roles: user.roles,
        githubId: ghUser.id,
      });

      // Spec 025 FR-007 Option-C: when `returnTo` is set in the
      // pending state, the caller wants to remain on the server
      // domain (e.g., Phase 2's /oauth/authorize consent screen).
      // Set the JWT as an HttpOnly `amalit_token` cookie on the
      // server's own origin and redirect to the server-local path.
      // The predicate in /auth/github already validated returnTo.
      //
      // **Cookie maxAge is derived from the JWT's `exp` claim**
      // (rather than hardcoded to 7d) so cookie lifetime tracks
      // JWT_EXPIRY env var changes automatically. Both expire
      // together; the cookie's HttpOnly bit prevents a stale token
      // from being read after expiry by JavaScript anyway.
      //
      // **`path: '/'`** is a deliberately broad scope: amalit_token
      // is the universal session cookie. /mcp does NOT consume
      // cookies (resolveAuthContext reads Authorization headers
      // only; see src/modules/auth/middleware/auth.ts), so this doesn't bypass
      // the explicit Bearer-token requirement at the MCP boundary.
      //
      // **Option-C honors the caller's returnTo regardless of isNew**,
      // because the OAuth flow (the only Option-C caller in v1) needs to
      // remain on the AS domain. Onboarding gating for new OAuth users is
      // a Phase 2 concern (the consent screen can check user state inline).
      if (pending.returnTo) {
        const { exp } = decodeJwt(jwt);
        const maxAge = exp ? exp * 1000 - Date.now() : 7 * 24 * 60 * 60 * 1000;
        setRenamedCookie(res, AUTH_COOKIE_NAME, jwt, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge,
          path: '/',
        });
        res.redirect(pending.returnTo);
        return;
      }

      // #477 Sink 1: hand off via a single-use, short-TTL code instead of
      // putting the 30-day JWT in the redirect URL. The portal's server `load`
      // redeems it at POST /auth/session (server-to-server) and sets the cookie
      // itself. redirect + isNew ride in the code record, not the URL. The
      // GitHub-flow clientState binds the finishing browser (session fixation).
      const handoffCode = await issueLoginCode({
        login,
        userId: user.id,
        redirect: pending.redirect,
        isNew,
        clientState: pending.clientState ?? null,
      });
      const frontendUrl =
        process.env.FRONTEND_URL || 'http://localhost:5173';
      const callbackUrl = new URL('/auth/callback', frontendUrl);
      callbackUrl.searchParams.set('code', handoffCode);
      res.redirect(callbackUrl.toString());
    } catch (err) {
      if (!(err instanceof RegistryUnavailable)) Sentry.captureException(err); // an outage is expected, not a fault
      failLoginCallback(res, 'github', phase, { status: err instanceof RegistryUnavailable ? 503 : 500, err });
    }
  });

  // ---------------------------------------------------------------------------
  // Google OAuth (Sign-in-with-Google, #581) — near-verbatim sibling of the
  // GitHub pair above; see those handlers for the rationale comments. The
  // shared pending-login-state store keys rows by provider, so a state minted
  // for one provider can never be replayed against the other's callback.
  // ---------------------------------------------------------------------------

  app.get('/auth/google', authRate, async (req, res) => {
    // Fail loud and early when the deployment doesn't carry the Google OAuth
    // client — a 302 built with an undefined client_id would send the user to
    // a Google error page instead.
    // #7190: the shared check, which also decides whether /capabilities lists `signin-google`.
    if (!isSignInProviderConfigured('google')) {
      res.status(503).json({ error: 'Google login is not configured on this server' });
      return;
    }

    const redirect = (req.query.redirect as string) || '/';

    let returnTo: string | undefined;
    const candidate = req.query.return_to;
    if (candidate !== undefined) {
      if (!isServerLocalPath(candidate)) {
        res.status(400).json({
          error: 'Invalid return_to: must be a server-local path (starts with / and not //, no protocol, no backslash, no control bytes).',
        });
        return;
      }
      returnTo = candidate;
    }

    const clientStateRaw = req.query.client_state;
    const clientState = typeof clientStateRaw === 'string' && clientStateRaw !== ''
      ? clientStateRaw
      : undefined;

    // #477 session-fixation binding, mandatory on the portal-handoff path —
    // same contract as /auth/github (Codex #504 P2).
    if (!returnTo && !clientState) {
      res.status(400).json({
        error: 'client_state is required — start login via the portal (/auth/start/google), not the backend URL directly.',
      });
      return;
    }

    const state = crypto.randomBytes(16).toString('hex');
    // #2204: the OIDC nonce, independent of `state` and `client_state`; only its hash is stored.
    const { nonce, nonceHash } = mintProviderNonce();
    if (!(await persistStateOrFail(res, state, { provider: 'google', data: { redirect, returnTo, clientState, providerNonceHash: nonceHash } }))) {
      return;
    }
    // #6772: the sign-in choice after "Switch account" asks for Google's account chooser; nothing else does.
    res.redirect(buildGoogleAuthUrl(state, nonce, { selectAccount: req.query.select_account === '1' }));
  });

  app.get('/auth/google/callback', authRate, async (req, res) => {
    const { code, state } = req.query as { code?: string; state?: string };

    if (!code || !state) {
      failLoginCallback(res, 'google', 'state_missing');
      return;
    }

    const pending = await claimStateOrFail(res, state, 'google');
    if (!pending) return;

    // #2204: what the ID token's nonce must match. Null = a row with no nonce hash (ceremony or ordinary), refused before any
    // exchange (#2282: no row is exempt).
    const nonceExpected = nonceExpectation(pending);
    if (!nonceExpected) {
      refuseUnboundNonce('google', pending);
      failLoginCallback(res, 'google', 'verify_failed');
      return;
    }

    // Diagnostics phase marker — see the GitHub callback.
    let phase: LoginFailureReason = 'exchange_failed';
    try {
      // #627 / spec 048: `isNew` derived from user-creation time (see the GitHub
      // callback). Captured before the lookup.
      const startedAt = Date.now();
      // Identity comes from the VERIFIED ID-token claims (issuer, audience,
      // signature against Google's JWKS) — never a bare decode.
      const idToken = await exchangeGoogleCode(code);
      phase = 'verify_failed';
      const identity = await verifyGoogleIdToken(idToken, nonceExpected);
      phase = 'internal_error';

      // amalit-server#8933 (S8b): the proof-only leg of accepting a link, before any user is resolved: never resolveGoogleUser, which
      // attaches a sign-in to an account with the same verified email.
      if (pending.linkProofHash) {
        await completeLinkProofLeg(res, { provider: 'google', linkProofHash: pending.linkProofHash, accountId: identity.sub });
        return;
      }

      // #1631 PR1b: a passkey ceremony's sign-in leg. #9920 (QATQ = A, cor:aut:040:09): Google cannot be asked to re-authenticate, so
      // the leg sent the account chooser and the person's pick counts as fresh, as for GitHub and Apple; what stays is this leg's own
      // state and nonce (checked above), its browser binding (at Confirm), single use and the 10 minutes. Lookup by the Google id
      // only: no email link, no creation. A Google id no live account holds gets the page that says so (`unlinked`), the same
      // for every such id, so it cannot tell an id that never existed from a deleted account. A Google id that ANOTHER live account holds is not
      // told apart here (the callback knows no session user): it goes on to Confirm as that account and is refused at the step that
      // spends it, which says it was another account (#10008; Victor on #9945: the chooser could learn as much by signing in with it).
      if (pending.ceremonyNonceHash) {
        // amalit-server#9061: the same browser binding may belong to a connection; its callback is never a fresh sign-in.
        if (await completeConnectCallback(req, res, {
          provider: 'google', ceremonyNonceHash: pending.ceremonyNonceHash, subject: identity.sub, label: identity.email,
        })) return;
        await completeCeremonyLeg(req, res, {
          provider: 'google', ceremonyNonceHash: pending.ceremonyNonceHash, requestedFor: pending.ceremonyStep ?? null,
          lookup: () => db.user.findFirst({ where: { googleId: identity.sub, deletedAt: null }, select: { id: true } }),
          unlinked: 'google',
        });
        return;
      }

      // Match order per #581: by googleId → by verified email (link) → create.
      const user = await resolveGoogleUser(identity);

      // #627 / spec 048: no workspace provisioned at signup; `isNew` is an
      // onboarding hint only.
      const isNew = user.createdAt.getTime() >= startedAt;

      // Same claim shape POST /auth/session rebuilds from the user row.
      // amalit-server#8929: the sign-in is proven; a suspended account may not start one on a server that blocks.
      if (await answerIfSuspended(res, 'google', user.id)) return;
      const login = await verifiedLoginEvidence(db, 'google');
      const jwt = await signJwt({
        login,
        sub: user.id,
        ae: user.accessEpoch,
        roles: user.roles,
        ...(user.email ? { email: user.email } : {}),
      });

      // Spec 025 FR-007 Option-C — cookie maxAge derived from the JWT exp so
      // both expire together (see the GitHub callback for the full rationale).
      if (pending.returnTo) {
        const { exp } = decodeJwt(jwt);
        const maxAge = exp ? exp * 1000 - Date.now() : 7 * 24 * 60 * 60 * 1000;
        setRenamedCookie(res, AUTH_COOKIE_NAME, jwt, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge,
          path: '/',
        });
        res.redirect(pending.returnTo);
        return;
      }

      // #477 Sink 1: single-use handoff code; the JWT never rides a URL.
      const handoffCode = await issueLoginCode({
        login,
        userId: user.id,
        redirect: pending.redirect,
        isNew,
        clientState: pending.clientState ?? null,
      });
      const frontendUrl =
        process.env.FRONTEND_URL || 'http://localhost:5173';
      const callbackUrl = new URL('/auth/callback', frontendUrl);
      callbackUrl.searchParams.set('code', handoffCode);
      res.redirect(callbackUrl.toString());
    } catch (err) {
      if (!(err instanceof RegistryUnavailable)) Sentry.captureException(err); // an outage is expected, not a fault
      failLoginCallback(res, 'google', phase, { status: err instanceof RegistryUnavailable ? 503 : 500, err });
    }
  });

  // ---------------------------------------------------------------------------
  // Apple OAuth (Sign in with Apple, #584) — sibling of the Google pair above;
  // see the GitHub handlers for the shared-machinery rationale. Apple-specific:
  // the callback is a POST (response_mode=form_post is forced by the `name
  // email` scopes) carrying code/state/user as urlencoded form fields, and the
  // user's name arrives in the `user` field on the FIRST authorization only.
  // The shared pending-login-state store keys rows by provider, so a state
  // minted for one provider can never be replayed against another's callback.
  // ---------------------------------------------------------------------------

  app.get('/auth/apple', authRate, async (req, res) => {
    // All four vars are required together (client id for the authorize URL,
    // team id + key id + private key for the token-call client secret) — a
    // half-configured deployment must fail loud here, not 500 mid-callback.
    // #7190: the shared check, which also decides whether /capabilities lists `signin-apple`.
    if (!isSignInProviderConfigured('apple')) {
      res.status(503).json({ error: 'Apple login is not configured on this server' });
      return;
    }

    const redirect = (req.query.redirect as string) || '/';

    let returnTo: string | undefined;
    const candidate = req.query.return_to;
    if (candidate !== undefined) {
      if (!isServerLocalPath(candidate)) {
        res.status(400).json({
          error: 'Invalid return_to: must be a server-local path (starts with / and not //, no protocol, no backslash, no control bytes).',
        });
        return;
      }
      returnTo = candidate;
    }

    const clientStateRaw = req.query.client_state;
    const clientState = typeof clientStateRaw === 'string' && clientStateRaw !== ''
      ? clientStateRaw
      : undefined;

    // #477 session-fixation binding, mandatory on the portal-handoff path —
    // same contract as /auth/github and /auth/google (Codex #504 P2).
    if (!returnTo && !clientState) {
      res.status(400).json({
        error: 'client_state is required — start login via the portal (/auth/start/apple), not the backend URL directly.',
      });
      return;
    }

    const state = crypto.randomBytes(16).toString('hex');
    // #2204: see the Google start route.
    const { nonce, nonceHash } = mintProviderNonce();
    if (!(await persistStateOrFail(res, state, { provider: 'apple', data: { redirect, returnTo, clientState, providerNonceHash: nonceHash } }))) {
      return;
    }
    res.redirect(buildAppleAuthUrl(state, nonce));
  });

  // POST, not GET: Apple form_posts the result cross-site. The state lives in
  // the server-side pending-login-state store (a DB row keyed by the body's
  // `state`), NOT in a cookie — which is load-bearing: SameSite=Lax cookies
  // are not sent on a cross-site POST, so a cookie-based state check here
  // would always fail. Don't "fix" this into cookies. The route-scoped
  // urlencoded parser is needed because the app only mounts JSON parsers
  // globally.
  app.post('/auth/apple/callback', authRate, express.urlencoded({ extended: false }), async (req, res) => {
    // typeof guards, not a cast: repeated form fields (`code=a&code=b`) parse
    // to arrays, which would slip past a bare truthiness check and 500 inside
    // the exchange. Non-string shapes collapse to the same 400 as absent
    // fields (mirrors POST /auth/session).
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = typeof body.code === 'string' ? body.code : '';
    const state = typeof body.state === 'string' ? body.state : '';
    const userField = body.user;

    if (!code || !state) {
      failLoginCallback(res, 'apple', 'state_missing');
      return;
    }

    const pending = await claimStateOrFail(res, state, 'apple');
    if (!pending) return;

    // #2204: what the ID token's nonce must match. Null = a row with no nonce hash (ceremony or ordinary), refused before any
    // exchange (#2282: no row is exempt).
    const nonceExpected = nonceExpectation(pending);
    if (!nonceExpected) {
      refuseUnboundNonce('apple', pending);
      failLoginCallback(res, 'apple', 'verify_failed');
      return;
    }

    // Diagnostics phase marker — see the GitHub callback.
    let phase: LoginFailureReason = 'exchange_failed';
    try {
      // #627 / spec 048: `isNew` derived from user-creation time (see the GitHub
      // callback). Captured before the lookup.
      const startedAt = Date.now();
      // Identity comes from the VERIFIED ID-token claims (issuer, audience,
      // signature against Apple's JWKS) — never a bare decode.
      const idToken = await exchangeAppleCode(code);
      phase = 'verify_failed';
      const identity = await verifyAppleIdToken(idToken, nonceExpected);
      phase = 'internal_error';

      // amalit-server#8933 (S8b): the proof-only leg of accepting a link, before any user is resolved: never resolveAppleUser. The
      // cross-site POST carries no cookie of this site; the context came in the pending login state.
      if (pending.linkProofHash) {
        await completeLinkProofLeg(res, { provider: 'apple', linkProofHash: pending.linkProofHash, accountId: identity.sub });
        return;
      }

      // #1631 PR1b: a passkey ceremony's sign-in leg. Lookup by the Apple id only: no email link, no creation.
      // Apple offers no re-authentication request, so a silent Apple session is accepted (R154 known limit).
      if (pending.ceremonyNonceHash) {
        // amalit-server#9061: as for Google.
        if (await completeConnectCallback(req, res, {
          provider: 'apple', ceremonyNonceHash: pending.ceremonyNonceHash, subject: identity.sub, label: identity.email,
        })) return;
        await completeCeremonyLeg(req, res, {
          provider: 'apple', ceremonyNonceHash: pending.ceremonyNonceHash, requestedFor: pending.ceremonyStep ?? null,
          lookup: () => db.user.findFirst({ where: { appleId: identity.sub, deletedAt: null }, select: { id: true } }),
        });
        return;
      }

      // First-authorization-only name capture; null on every later login.
      const name = parseAppleUserField(userField);

      // Match order per #584: by appleId → by verified email (link) → create.
      const user = await resolveAppleUser(identity, name);

      // #627 / spec 048: no workspace provisioned at signup; `isNew` is an
      // onboarding hint only.
      const isNew = user.createdAt.getTime() >= startedAt;

      // Same claim shape POST /auth/session rebuilds from the user row.
      // amalit-server#8929: the sign-in is proven; a suspended account may not start one on a server that blocks.
      if (await answerIfSuspended(res, 'apple', user.id)) return;
      const login = await verifiedLoginEvidence(db, 'apple');
      const jwt = await signJwt({
        login,
        sub: user.id,
        ae: user.accessEpoch,
        roles: user.roles,
        ...(user.email ? { email: user.email } : {}),
      });

      // Spec 025 FR-007 Option-C — cookie maxAge derived from the JWT exp so
      // both expire together (see the GitHub callback for the full rationale).
      if (pending.returnTo) {
        const { exp } = decodeJwt(jwt);
        const maxAge = exp ? exp * 1000 - Date.now() : 7 * 24 * 60 * 60 * 1000;
        setRenamedCookie(res, AUTH_COOKIE_NAME, jwt, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          maxAge,
          path: '/',
        });
        res.redirect(pending.returnTo);
        return;
      }

      // #477 Sink 1: single-use handoff code; the JWT never rides a URL.
      const handoffCode = await issueLoginCode({
        login,
        userId: user.id,
        redirect: pending.redirect,
        isNew,
        clientState: pending.clientState ?? null,
      });
      const frontendUrl =
        process.env.FRONTEND_URL || 'http://localhost:5173';
      const callbackUrl = new URL('/auth/callback', frontendUrl);
      callbackUrl.searchParams.set('code', handoffCode);
      res.redirect(callbackUrl.toString());
    } catch (err) {
      if (!(err instanceof RegistryUnavailable)) Sentry.captureException(err); // an outage is expected, not a fault
      failLoginCallback(res, 'apple', phase, { status: err instanceof RegistryUnavailable ? 503 : 500, err });
    }
  });
}
