/**
 * Sign-in by an emailed link: `POST /auth/email` sends it, `GET /auth/email/verify` redeems it (hadron-server#6899).
 * For the App Review demo address only (`../auth/reviewDemo.ts`), `/auth/email/code` takes a fixed code instead.
 * The handlers stood in `src/composition/server.ts` and moved here unchanged; `auth`'s manifest names the mount
 * (`module.ts`, `routes.emailSignIn`) and the composition calls it where the routes stood.
 */
import crypto from 'crypto';
import * as Sentry from '@sentry/node';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { decodeJwt } from 'jose';
import { db } from '../../../shared/integrations/db/client.js';
import { respondInternalFault } from '../../../shared/lib/internalFault.js';
import { setRenamedCookie } from '../../../shared/lib/renamedRequestNames.js';
import { buildAuthRateAdmission } from '../auth/authRate.js';
import { AUTH_COOKIE_NAME } from '../auth/cookieName.js';
import { verifiedLoginEvidence } from '../auth/loginEvidence.js';
import { readMagicLink, sendMagicLink, signJwt, useMagicLink, validateEmailSendRequest } from '../auth/index.js';
import { PORTAL_REVIEW_CODE_TEMPLATE } from '../auth/email-entry.template.js';
import { buildAuthorizeCsrfProtection, renderTemplate } from '../auth/oauth.js';
import { isReviewDemoActive, isReviewDemoEmail, reviewDemoUserFor } from '../auth/reviewDemo.js';
import { requireSignupBotCheck } from '../auth/turnstile.js';
import { issueLoginCode } from '../auth/authHandoff.js';
import { isServerLocalPath } from '../auth/server-local-path.js';
import { RegistryUnavailable } from '../lib/registry/registryUnavailable.js';
import { AccountSuspended, assertMayStartSignIn } from '../lib/registry/signInGate.js';
import { MagicLinkSpentError, provisionEmailUser } from '../auth/userProvision.js';
import type { EmailSendLimits } from './emailSendLimits.js';

/**
 * The App Review demo address gets a code page, not mail. Runs before every limiter and the bot check, as in
 * `POST /oauth/authorize/email`: nothing is sent, so nobody's send budget may be spent. `accessCode` tells the portal to
 * send the browser to `GET /auth/email/code`.
 */
function answerReviewDemoAddress(req: Request, res: Response, next: NextFunction): void {
  const { emailSend } = req as Request & { emailSend: { email: string } };
  if (!isReviewDemoEmail(emailSend.email)) {
    next();
    return;
  }
  res.json({ ok: true, accessCode: true });
}

/** The portal origin a finished sign-in returns to. */
const portalCallbackUrl = () => new URL('/auth/callback', process.env.FRONTEND_URL || 'http://localhost:5173');

const localPathOr = (value: unknown, fallback: string): string => (isServerLocalPath(value) ? value : fallback);

/** #505: the portal's browser nonce (64 hex, the form every other sign-in door takes), without which no login handoff code may be minted. */
const CLIENT_STATE = /^[0-9a-f]{64}$/;
const clientStateOf = (value: unknown): string | null => (typeof value === 'string' && CLIENT_STATE.test(value) ? value : null);

export function mountEmailSignInRoutes(app: Express, { emailSendPerIpRateLimit, emailRecipientRateLimit, reviewCodeRateLimit }: EmailSendLimits): void {
  // #4675: the verification navigation may answer a refusal with the page; the API routes never do.
  const authRate = buildAuthRateAdmission(db, { protocol: 'rest', credential: 'none', form: 'page' });

  // ---------------------------------------------------------------------------
  // Email magic-link auth
  // ---------------------------------------------------------------------------

  // #560: both brakes run BEFORE the handler, so a throttled request never
  // reaches Resend. Per-IP bounds one attacker; per-address bounds what one
  // victim's inbox receives, which per-IP cannot do — spreading a single
  // target across many source addresses is how an email bomb is actually sent.
  app.post(
    '/auth/email',
    // Validate FIRST: the limiters must only ever count requests that will
    // actually attempt a send. See validateEmailSendRequest for why this
    // ordering is the fix rather than a style choice.
    validateEmailSendRequest,
    answerReviewDemoAddress,
    emailSendPerIpRateLimit,
    // #2257: bot check after the no-send validation and before the recipient
    // limiter, so a refused request neither burns a token nor a victim's budget.
    requireSignupBotCheck,
    emailRecipientRateLimit,
    async (req, res) => {
      const { redirect } = req.body as { redirect?: string };

      // Already validated by `validateEmailSendRequest` above, which answered
      // 400 for anything unsendable BEFORE the limiters counted it. The handler
      // reads that result rather than re-deriving it: a second copy of the rule
      // here is exactly what drifted from the first (@codex, PR #1238), where a
      // whitespace-only `client_state` was skipped by both budgets and still
      // sent mail.
      //
      // #505: the nonce binds every handoff code to one browser
      // (session-fixation defense). The portal supplies it via
      // /auth/start/email; a direct caller without it would otherwise mint an
      // unbound, transferable code any browser could redeem.
      const { emailSend } = req as typeof req & { emailSend: { email: string; clientState: string } };
      const clientStateHash = crypto
        .createHash('sha256')
        .update(emailSend.clientState)
        .digest('hex');
      try {
        await sendMagicLink(emailSend.email, db, redirect, clientStateHash);
        res.json({ ok: true });
      } catch (err) {
        Sentry.captureException(err);
        respondInternalFault(res, 'auth/email', err);
      }
    },
  );

  // ---------------------------------------------------------------------------
  // App Review demo code, portal door. The app's door is /oauth/authorize/email/code; without this one a reviewer who
  // opens the portal from the app, or deletes the account there, waits for a mail they cannot read. While the demo
  // access is off the page answers 404 and the POST signs nobody in. The page asks for the address again: it is personal
  // data that must not ride in the URL, and without it anyone could guess codes knowing nothing.
  // ---------------------------------------------------------------------------
  const csrf = buildAuthorizeCsrfProtection();

  app.get('/auth/email/code', authRate, (req, res) => {
    if (!isReviewDemoActive()) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const clientState = clientStateOf(req.query.client_state);
    if (!clientState) {
      res.status(400).json({ error: 'client_state is required — start the sign-in from the portal.' });
      return;
    }
    // `form-action` names the portal too: Chromium enforces it on the redirect that follows the POST.
    res.status(200).set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'self' ${portalCallbackUrl().origin}; frame-ancestors 'none'`,
    }).type('html').send(renderTemplate(PORTAL_REVIEW_CODE_TEMPLATE, {
      csrfToken: csrf.generateCsrfToken(req, res),
      clientState,
      redirect: localPathOr(req.query.redirect, '/'),
    }));
  });

  // Every refusal is one generic 400. Success mints the same single-use handoff code a verified magic link does, bound
  // to the portal browser's nonce, with the same login evidence: the reviewer has just proved the demo account's only
  // credential, so account deletion accepts it as a fresh sign-in.
  app.post('/auth/email/code', reviewCodeRateLimit, express.urlencoded({ extended: false }), csrf.doubleCsrfProtection, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientState = clientStateOf(body.client_state);
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    try {
      const user = clientState ? await reviewDemoUserFor(text(body.email), text(body.code)) : null;
      if (!user) {
        res.status(400).json({ error: 'Sign-in failed' });
        return;
      }
      // amalit-server#8929: the code is proven; a suspended account may not start a sign-in on a server that blocks.
      if (await answerIfSuspended(res, user.id)) return;
      const callbackUrl = portalCallbackUrl();
      callbackUrl.searchParams.set('code', await issueLoginCode({
        login: await verifiedLoginEvidence(db, 'email'),
        userId: user.id,
        redirect: localPathOr(body.redirect, '/'),
        isNew: false,
        clientState,
      }));
      res.redirect(303, callbackUrl.toString());
    } catch (err) {
      Sentry.captureException(err);
      respondInternalFault(res, 'auth/email/code', err);
    }
  });

  app.get('/auth/email/verify', authRate, async (req, res) => {
    const { token, redirect: redirectParam, return_to: returnToRaw } = req.query as {
      token?: string;
      redirect?: string;
      return_to?: unknown;
    };
    if (!token) {
      res.status(400).json({ error: 'Missing token' });
      return;
    }

    // #804 Option-C: `return_to` rides in the emailed verify URL (appended by
    // sendMagicLink for links requested from the OAuth email-entry page).
    // Validate with the SAME strict server-local-path predicate as the
    // github/google/apple legs — and BEFORE consuming the single-use token, so
    // a tampered value 400s without burning a link the user could still use.
    let returnTo: string | undefined;
    if (returnToRaw !== undefined) {
      if (!isServerLocalPath(returnToRaw)) {
        res.status(400).json({
          error: 'Invalid return_to: must be a server-local path (starts with / and not //, no protocol, no backslash, no control bytes).',
        });
        return;
      }
      returnTo = returnToRaw;
    }

    try {
      // #627 / spec 048: `isNew` derived from user-creation time (see the GitHub
      // callback). Captured before the upsert.
      const startedAt = Date.now();
      // amalit-server#8924: read here, spent by `provisionEmailUser` (inside the creating transaction for a new account), so a
      // sign-up the registry refuses leaves the link unspent.
      const result = await readMagicLink(token, db);
      if (!result) {
        res.status(400).json({ error: 'Invalid or expired token' });
        return;
      }
      // #505 (Codex #511 P2): a token minted before this deploy — or by any path
      // that skipped the clientState requirement — carries no binding hash.
      // Refuse it rather than mint an UNBOUND, transferable handoff code (which
      // would leave the email fixation gap open for still-valid legacy tokens).
      // Fail closed: the user re-requests and gets a bound link. the refusal below spends the token, so a refused one cannot be retried.
      //
      // #804 Option-C exemption: a token minted via /oauth/authorize/email
      // carries NO clientStateHash by design — the magic link opens out-of-band
      // (on iOS, the system browser OUTSIDE the app's auth session), so binding
      // to the requesting browser is impossible. The Option-C branch below
      // mints no handoff code (it sets the amalit_token cookie on THIS origin
      // and redirects to the validated server-local return_to), so there is
      // nothing to bind — the same exemption the github/google/apple Option-C
      // legs document. An unbound token WITHOUT a return_to still fails closed
      // here; a BOUND (portal) token always takes the handoff path below, so
      // appending return_to to a portal link cannot bypass the #505 binding.
      const isOptionC = !result.clientStateHash && returnTo !== undefined;
      if (!result.clientStateHash && !isOptionC) {
        await useMagicLink(token, db); // the refusal spends the link, as it did when the read spent it
        res.status(400).json({ error: 'Invalid or expired token' });
        return;
      }

      // Upsert user by email (+ pool principal, #692; one retry on a lost email-unique race, #442).
      let user;
      try {
        user = await provisionEmailUser(db, result.email, { spend: (d) => useMagicLink(token, d) });
      } catch (err) {
        // Another request spent the link between the read and the use: the same answer as an expired one.
        if (!(err instanceof MagicLinkSpentError)) throw err;
        res.status(400).json({ error: 'Invalid or expired token' });
        return;
      }

      // #627 / spec 048: no workspace provisioned at signup; `isNew` is an
      // onboarding hint only.
      const isNew = user.createdAt.getTime() >= startedAt;

      // #4339 (decision of 2026-11-17, recorded on the private tracker): sign-in never depends on a passkey and never prompts for one, whatever the
      // passkey switches say and whatever passkeys this person holds. A passkey is asked for only by an act that needs
      // one (signing). This reverses the #1897 B1 step that redirected here to /auth/passkey/sign-in (the passkey-for-every-magic-link
      // rule, withdrawn 2026-11-18 (Holger)),
      // which dead-ended every user without a passkey. Nothing on a sign-in path begins a passkey step now: a valid magic
      // link signs the user in (hrn:node:hadronmemory.com:specs:cor:aut:030:01).
      // #804 Option-C: same contract as the github/google/apple callbacks —
      // set the JWT as an HttpOnly `amalit_token` cookie on THIS server's
      // origin and 302 to the validated server-local return_to (the original
      // /oauth/authorize URL), which then renders consent and completes the
      // standard code+PKCE dance. Cookie maxAge derived from the JWT exp so
      // both expire together (see the GitHub callback for the full
      // rationale). Option-C honors return_to regardless of isNew.
      // amalit-server#8929: the link is proven (and spent); a suspended account may not start a sign-in on a server that blocks.
      if (await answerIfSuspended(res, user.id)) return;
      const login = await verifiedLoginEvidence(db, 'email');
      if (isOptionC) {
        const jwt = await signJwt({
          login,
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
        res.redirect(returnTo!);
        return;
      }

      // #477 Sink 1: hand off via a single-use code, not the JWT-in-URL.
      // #505 session-fixation binding: the handoff code inherits the
      // clientStateHash stored on the token at request time (the SHA-256 of the
      // portal's browser nonce). At /auth/session the redeeming browser must
      // present the matching raw nonce from its cookie — so the browser that
      // REQUESTED the link is the only one that can complete sign-in. (This
      // makes email magic links same-browser-only by design; cross-device open
      // is intentionally no longer supported — the fixation defense requires it.)
      // Custom redirect (e.g., from invite link) takes priority; otherwise the
      // portal's default landing (it branches on `isNew` itself for onboarding).
      // `redirectParam` rides in the emailed verify URL, so validate it with the
      // strict server-local-path predicate before using it as the post-login
      // redirect — a tampered `&redirect=https://evil` must not become an open
      // redirect (PR #770 review, Copilot). Falls back to `/` when not local.
      const dest = redirectParam && isServerLocalPath(redirectParam) ? redirectParam : '/';
      const code = await issueLoginCode({
        login,
        userId: user.id,
        redirect: dest,
        isNew,
        clientStateHash: result.clientStateHash,
      });
      const callbackUrl = portalCallbackUrl();
      callbackUrl.searchParams.set('code', code);
      res.redirect(callbackUrl.toString());
    } catch (err) {
      // amalit-server#8924: the registry is down and this sign-up needed it. Nothing was created and the link is unspent.
      if (err instanceof RegistryUnavailable) {
        res.status(503).json({ error: err.message, code: 'REGISTRY_UNAVAILABLE' });
        return;
      }
      Sentry.captureException(err);
      respondInternalFault(res, 'auth/email/verify', err);
    }
  });
}

/** Answers 403 `ACCOUNT_SUSPENDED` and returns true when the account is suspended and this server blocks (amalit-server#8929); false otherwise. */
async function answerIfSuspended(res: express.Response, userId: string): Promise<boolean> {
  try {
    await assertMayStartSignIn(db, userId);
    return false;
  } catch (err) {
    if (!(err instanceof AccountSuspended)) throw err;
    res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    return true;
  }
}
