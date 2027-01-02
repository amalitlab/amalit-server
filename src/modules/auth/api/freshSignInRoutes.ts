/**
 * #1631 PR1b slice 2 (cor:aut:040:09): the passkey ceremony's sign-in legs, on the server origin.
 *
 * A leg proves who the person is to ONE ceremony browser and signs them in to nothing: no JWT, no handoff code,
 * no `amalit_token`. Mounted only while `freshSignInSurface().served` holds (amalit-server#9063): passkey registration
 * is on (#1895, like the other ceremony routes) or the legs' own switch `FRESH_SIGN_IN_ENABLED` is; while neither is on
 * nothing is mounted. The own switch serves the legs and nothing else: the passkey steps stay on registration alone.
 *
 * - `POST /passkeys/sign-in/<github|google|apple>/start` sets the `amalit_ceremony_browser` cookie and writes a
 *   pending login state carrying its SHA-256. The provider's ordinary callback sees that column and hands off to
 *   {@link completeCeremonyLeg}, which looks the identity up (never links, never creates), records an unconfirmed
 *   fresh sign-in, and redirects to the confirm page with a leg id minted there, so the starting browser never
 *   learns it (Ruth's §10 condition 1, #1631 6309332208). The leg id travels only in the Strict
 *   `amalit_ceremony_leg` cookie scoped to the confirm path, never in a URL a person could be asked to paste
 *   (Rook, #1631 6316353964).
 * - `POST /passkeys/sign-in/email` sets the same cookie and, for a live user only, emails a link. The response is
 *   the same whether or not the address belongs to anyone, and no account is ever created (Vera 6309336028).
 * - `GET /passkeys/sign-in/confirm` and `GET /passkeys/sign-in/email/verify` only RENDER a confirm form (a mail
 *   scanner's GET spends nothing). `POST /passkeys/sign-in/confirm` is the same-origin POST that carries the Strict
 *   cookies, and confirms only when the leg secret (the leg cookie, or the emailed token in the form) and the
 *   browser cookie both match. The leg cookie is cleared whatever the outcome.
 *
 * hadron-internal#302 (cor:aut:030:01): a leg is for ONE step, decided here from the `next` page the request names, from a fixed
 * map ({@link NEXT_PAGE_STEP}), never from the fallback page {@link nextPageOf} gives. A `next` the server does not serve is
 * refused at the start; no `next` is a leg for no step, which confirms but is spent by none. The step is stored with the leg
 * (the email leg at once, an IdP leg through its pending login state), and only that step may spend it. The email start also
 * refuses a step no email confirmation can be spent for ({@link EMAIL_LEG_REFUSED_STEPS}), with the same answer.
 *
 * Every refusal is one uniform answer. Consuming a confirmed fresh sign-in is `consumeFreshSignIn`, for the
 * ceremony steps (PR2 register, PR3 revoke); the step that consumes clears the cookie with
 * {@link clearCeremonyBrowserCookie}.
 */
import { isSuspendedHere } from '../lib/registry/credentialSuspension.js';
import { getProjectBaseUrl } from '../../../shared/lib/baseUrl.js';
import { createHash, randomBytes } from 'node:crypto';
import express, { type Express, type Request, type RequestHandler, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import * as Sentry from '@sentry/node';
import { db } from '../../../shared/integrations/db/client.js';
import { buildAuthUrl } from '../auth/github.js';
import { buildGoogleAuthUrl } from '../auth/google.js';
import { buildAppleAuthUrl } from '../auth/apple.js';
import { isSignInProviderConfigured } from '../auth/signInProviders.js';
import { CEREMONY_LINK_NEXT_STEP, EMAIL_MAX_LENGTH, isEmailSenderConfigured, sendCeremonySignInLink, type CeremonyLinkPurpose } from '../auth/email.js';
import { mintProviderNonce } from '../auth/providerNonce.js';
import { createPendingLoginState, LOGIN_STATE_TTL_MS, type LoginProvider } from '../auth/pendingLoginState.js';
import {
  confirmFreshSignIn, FRESH_SIGN_IN_LEG_TTL_SECONDS, FRESH_SIGN_IN_MAX_AGE_SECONDS, recordIdpSignIn, startEmailSignIn, sweepFreshSignIns,
  type FreshSignInPurpose,
} from '../lib/passkeys/freshSignIn.js';
import { PASSKEY_CEREMONY_TTL_SECONDS } from '../lib/passkeys/ceremony.js';
import { signingCeremonyOrigins } from '../lib/signing/config.js';
import { freshSignInSurface } from '../lib/signing/surface.js';
import { page, PAGE_HEADERS } from './ceremonyPages.js';
import { clearRenamedCookie, readRenamedCookie, setRenamedCookie, type RenamedCookie } from '../../../shared/lib/renamedRequestNames.js';

export const CEREMONY_BROWSER_COOKIE = 'amalit_ceremony_browser';
/**
 * amalit-server#8429: the binding this browser held before its latest start, kept for the confirm path only, so a
 * link sent before a second "Send link" still confirms here. Every start still MINTS a new binding: a leg is never
 * bound to a value the request presented (a planted cookie must not decide which binding a new leg gets).
 */
export const CEREMONY_BROWSER_PREV_COOKIE = 'amalit_ceremony_browser_prev';
/** The IdP leg id, set by the callback for the confirm path only. */
export const CEREMONY_LEG_COOKIE = 'amalit_ceremony_leg';
/** Which passkey page the leg was started from, so the confirm page can link back. Not a secret; allowlisted. */
export const CEREMONY_NEXT_COOKIE = 'amalit_ceremony_next';
// 'sign-in' (#1897 B2): the person came from an email sign-in that has no passkey yet; after the second link confirms
// them, the confirm page leads back to the registration page, which then leads to the sign-in page.
// amalit-server#8429: 'register-account' and 'register-action' carry the register page's fixed return targets (see
// ceremonyClientPages.ts) through the email round trip. A fixed list: never a URL from the request.
export const CEREMONY_NEXT_PAGES = {
  register: '/passkeys/register', window: '/passkeys/window/end', revoke: '/passkeys/revoke', 'sign-in': '/passkeys/register?next=sign-in',
  'register-account': '/passkeys/register?return=account', 'register-action': '/passkeys/register?return=action',
  // amalit-server#9061: the pages that connect and remove a provider sign-in (signInLinkRoutes.ts).
  'connect-apple': '/passkeys/sign-ins/connect/apple?return=account',
  'connect-github': '/passkeys/sign-ins/connect/github?return=account',
  'connect-google': '/passkeys/sign-ins/connect/google?return=account',
  'disconnect-apple': '/passkeys/sign-ins/disconnect/apple?return=account',
  'disconnect-google': '/passkeys/sign-ins/disconnect/google?return=account',
  'disconnect-github': '/passkeys/sign-ins/disconnect/github?return=account',
} as const;
export type NextPage = keyof typeof CEREMONY_NEXT_PAGES;
/**
 * amalit-server#9063: the next pages that are SERVED, which is what a confirm or refusal page may link to. Today's six lead
 * to passkey steps, so they are served exactly when passkey registration is on; a page for a step that is not a passkey step
 * (connect and disconnect a sign-in, amalit-server#9061) is served whenever the legs are (`freshSignInSurface().served`).
 * With registration off and the legs on, only those are, and the pages link to no passkey page.
 */
export function servedNextPages(env: NodeJS.ProcessEnv = process.env): readonly NextPage[] {
  const { registration, served } = freshSignInSurface(env);
  const all = Object.keys(CEREMONY_NEXT_PAGES) as NextPage[];
  if (registration) return all;
  return served ? all.filter((p) => p.startsWith('connect-') || p.startsWith('disconnect-')) : [];
}
/** The page a `next` value names when it is served, else the default served page ('register'), else none. */
export function nextPageOf(v: unknown, env: NodeJS.ProcessEnv = process.env): NextPage | null {
  const served = servedNextPages(env);
  if (typeof v === 'string' && Object.hasOwn(CEREMONY_NEXT_PAGES, v) && served.includes(v as NextPage)) return v as NextPage;
  return served.includes('register') ? 'register' : null;
}
/**
 * hadron-internal#302: the step a leg started from each page is for, the only step its fresh sign-in may be spent for. Every
 * page names one, so a new page cannot be added without deciding it.
 */
export const NEXT_PAGE_STEP: Record<NextPage, FreshSignInPurpose> = {
  register: 'register', 'sign-in': 'register', 'register-account': 'register', 'register-action': 'register',
  window: 'end-window', revoke: 'revoke',
  'connect-apple': 'connect:apple', 'connect-github': 'connect:github', 'connect-google': 'connect:google',
  'disconnect-apple': 'disconnect:apple', 'disconnect-google': 'disconnect:google', 'disconnect-github': 'disconnect:github',
};
/**
 * hadron-internal#302: the page and step of a leg from the `next` its start request carried. Absent (undefined or null) is a leg
 * for no step: it confirms, and is spent by none. It is kept rather than refused, as the issue's gate says: a start without
 * `next` was answered before the step existed and still is; only what the leg can spend changed. A `next` that names no page, or a page not served now, is refused (null):
 * never {@link nextPageOf}'s default page, which would make any unknown value a registration confirmation.
 */
export function legStepOf(v: unknown, env: NodeJS.ProcessEnv = process.env): { page: NextPage | null; step: FreshSignInPurpose | null } | null {
  if (v === undefined || v === null) return { page: null, step: null };
  if (typeof v !== 'string' || !Object.hasOwn(CEREMONY_NEXT_PAGES, v) || !servedNextPages(env).includes(v as NextPage)) return null;
  return { page: v as NextPage, step: NEXT_PAGE_STEP[v as NextPage] };
}
/**
 * The steps an email leg is never started for. Removing a passkey takes another passkey or a provider sign-in, never an emailed
 * link (`revoke.ts` refuses an email confirmation, cor:aut:040:08), and its page offers no email form; an email leg for it could
 * be confirmed and then spent by nothing. The email start refuses such a `next` with the answer it gives a `next` it does not
 * know, at the same point (before the limiters and any lookup), so the two cannot be told apart. The IdP starts still take it.
 */
export const EMAIL_LEG_REFUSED_STEPS: ReadonlySet<FreshSignInPurpose> = new Set<FreshSignInPurpose>(['revoke']);
/** The step a confirmation started from `next` is for, in the email's and confirm page's words. */
const purposeOf = (next: NextPage | null): CeremonyLinkPurpose => {
  if (next === null) return 'confirm';
  if (next.startsWith('connect-')) return 'connect';
  if (next.startsWith('disconnect-')) return 'disconnect';
  return next === 'window' || next === 'revoke' ? next : 'register';
};
/** The button back to the step's page, or nothing when no page is served for it. */
const nextButton = (label: string, next: NextPage | null) => (next === null ? '' : `\n<p><a class="button" href="${CEREMONY_NEXT_PAGES[next]}">${label}</a></p>`);
/**
 * amalit-server#8429: after Confirm the binding lasts the confirmation's 10 minutes (cor:aut:040:09) plus one ceremony
 * opened at their very end, so the browser never loses it while the confirmation or a ceremony bound from it is live.
 * The confirmation's own 10 minutes are decided by the database (`consumeFreshSignIn`); this only keeps the cookie.
 */
export const CEREMONY_BROWSER_CONFIRMED_TTL_SECONDS = FRESH_SIGN_IN_MAX_AGE_SECONDS + PASSKEY_CEREMONY_TTL_SECONDS;
if (CEREMONY_BROWSER_CONFIRMED_TTL_SECONDS * 1000 > LOGIN_STATE_TTL_MS) {
  throw new Error('the renewed ceremony browser cookie must not outlive the pending login state');
}
/** The browser binding outlives an IdP round trip, but never the pending login state it rides with. */
export const CEREMONY_BROWSER_TTL_SECONDS = FRESH_SIGN_IN_LEG_TTL_SECONDS;
if (CEREMONY_BROWSER_TTL_SECONDS * 1000 > LOGIN_STATE_TTL_MS) {
  throw new Error('the ceremony browser cookie must not outlive the pending login state');
}
/** Requests a minute per client IP, across the IdP start and confirm routes (the email leg has its own limiters). */
export const FRESH_SIGN_IN_RATE_LIMIT_PER_MINUTE = 30;
export const FRESH_SIGN_IN_CONFIRM_PATH = '/passkeys/sign-in/confirm';
export const FRESH_SIGN_IN_EMAIL_VERIFY_PATH = '/passkeys/sign-in/email/verify';

const sha256Hex = (v: string) => createHash('sha256').update(v).digest('hex');
const LEG_SECRET = /^[A-Za-z0-9_-]{43}$/;

function cookieValue(req: Request, name: RenamedCookie = CEREMONY_BROWSER_COOKIE): string | null {
  return readRenamedCookie(req, name);
}

/** Exact allowlist match on the Origin header; absent, unlisted or an empty allowlist refuses. */
export function originAllowed(req: Request): boolean {
  const origin = req.headers.origin;
  return typeof origin === 'string' && signingCeremonyOrigins().includes(origin);
}

export const cookieOptions = (req: Request, path = '/passkeys') => ({
  httpOnly: true, sameSite: 'strict' as const, path,
  secure: process.env.NODE_ENV === 'production' || req.secure,
});

/**
 * Mint the ceremony browser's nonce, set it as the Strict cookie, and return its SHA-256 (all the server keeps). The
 * binding it replaces is kept for the confirm path only (amalit-server#8429), so an earlier link still confirms.
 */
function issueCeremonyBrowser(req: Request, res: Response): string {
  const previous = cookieValue(req);
  if (previous && LEG_SECRET.test(previous)) {
    setRenamedCookie(res, CEREMONY_BROWSER_PREV_COOKIE, previous, { ...cookieOptions(req, FRESH_SIGN_IN_CONFIRM_PATH), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
  }
  const nonce = randomBytes(32).toString('base64url');
  setRenamedCookie(res, CEREMONY_BROWSER_COOKIE, nonce, { ...cookieOptions(req), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
  return sha256Hex(nonce);
}

/** Remember which page started the leg; a leg for no step forgets any page an earlier leg left. */
function rememberNextPage(req: Request, res: Response, page: NextPage | null): void {
  if (page === null) return void clearRenamedCookie(res, CEREMONY_NEXT_COOKIE, cookieOptions(req));
  setRenamedCookie(res, CEREMONY_NEXT_COOKIE, page, { ...cookieOptions(req), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
}

/** Clear the ceremony browser cookie. The ceremony step that consumes a fresh sign-in calls this on success. */
export function clearCeremonyBrowserCookie(req: Request, res: Response): void {
  clearRenamedCookie(res, CEREMONY_BROWSER_COOKIE, cookieOptions(req));
}

/**
 * amalit-server#9920, #10008: what a leg says when the provider account the person chose has no live account behind it. One fixed
 * text per provider, taken by key and never a caller's string: an account that never existed and one that is gone read the same, and
 * a body cannot carry markup. A provider that joins adds its row here, and the same-body rule with it.
 */
export const UNLINKED_TEXT = {
  google: "This Google account isn't connected to your account. Choose the one that is, or confirm in another way.",
} as const;
export type UnlinkedProvider = keyof typeof UNLINKED_TEXT;

function refusePage(res: Response, status = 403, next: NextPage | null = nextPageOf(undefined), unlinked?: UnlinkedProvider): void {
  // amalit-server#8429: every refusal carries the way forward, in the same place (none when no page is served, #9063).
  res.status(status).set(PAGE_HEADERS).type('html').send(page('Not confirmed',
    unlinked
      ? `<h1>Not confirmed</h1><p>${UNLINKED_TEXT[unlinked]}</p>${nextButton('Confirm again', next)}`
      : `<h1>This link can't be used</h1><p>It may have expired, been used already, or been opened in a different browser from the one that asked for it.</p>${nextButton('Confirm again', next)}`));
}

/**
 * The confirm form. An IdP leg's page carries no secret (its leg id is in the cookie); the email leg's carries the token.
 * amalit-server#8429: it says, in plain words, what Confirm leads to, and keeps the same-browser rule and the warning.
 */
function confirmFormPage(res: Response, next: NextPage | null, emailToken?: string): void {
  const step = CEREMONY_LINK_NEXT_STEP[purposeOf(next)];
  const title = emailToken ? `Confirm this is your email${step ? `, then ${step}` : ''}` : `Confirm it's you${step ? `, then ${step}` : ''}`;
  res.status(200).set(PAGE_HEADERS).type('html').send(page(title,
    `<h1>${title}</h1><p>Press Confirm in this browser: it must be the same browser where you started.</p>
<p><strong>Never share this page's address with anyone</strong>, including a person or assistant who asks for it.</p>
<form method="post" action="${FRESH_SIGN_IN_CONFIRM_PATH}">${emailToken ? `<input type="hidden" name="token" value="${emailToken}">` : ''}
<button type="submit">Confirm</button></form>`));
}

/** A uniform JSON refusal for the start routes. */
const refuseJson = (res: Response) =>
  res.status(403).type('application/json').set('Cache-Control', 'no-store').send('{"error":"forbidden"}');

/**
 * The provider callback's ceremony branch. `lookup` must find the user by the PROVIDER'S OWN id only (no email
 * linking, no creation) and return null for an unknown or deleted user (Ruth's §10 condition 3). `method` is the
 * provider whose callback ran, never request input (condition 5). `requestedFor` is the step the start route stored on the pending
 * login state (hadron-internal#302), null for none. Writes the response in every case.
 */
export async function completeCeremonyLeg(
  req: Request,
  res: Response,
  input: {
    provider: LoginProvider; ceremonyNonceHash: string; requestedFor: FreshSignInPurpose | null;
    lookup: () => Promise<{ id: string } | null>; unlinked?: UnlinkedProvider;
  },
): Promise<void> {
  // A state minted while a switch was on must not complete after it was turned off: it completes only while the legs are
  // served now (registration or their own switch, #9063), whichever one was on when it began.
  if (!freshSignInSurface().served) return refusePage(res);
  const user = await input.lookup();
  if (!user) return refusePage(res, 403, nextPageOf(undefined), input.unlinked);
  // amalit-server#9738: no fresh sign-in is recorded for a suspended person; every act that spends one refuses them too.
  if (isSuspendedHere(await db.user.findUnique({ where: { id: user.id }, select: { registrySuspendedAt: true, localSuspendedAt: true } }))) {
    return refusePage(res);
  }
  const { legId } = await recordIdpSignIn(db, {
    userId: user.id, method: input.provider, browserNonceHash: input.ceremonyNonceHash, requestedFor: input.requestedFor,
  });
  setRenamedCookie(res, CEREMONY_LEG_COOKIE, legId, { ...cookieOptions(req, FRESH_SIGN_IN_CONFIRM_PATH), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
  res.status(303).set(PAGE_HEADERS).location(FRESH_SIGN_IN_CONFIRM_PATH).end();
}

/** `configured` is #7190's shared check: the leg serves a provider exactly when its `/auth/<provider>` route does. */
const PROVIDERS: Record<LoginProvider, { configured: () => boolean; url: (state: string, nonce: string) => string }> = {
  github: { configured: () => isSignInProviderConfigured('github'), url: (s) => buildAuthUrl(s) },
  google: {
    configured: () => isSignInProviderConfigured('google'),
    // #9920 (QATQ = A): Google does not support re-authentication requests (no `max_age`, no `auth_time` to check), so the leg
    // asks for the account chooser, and the person picking a Google account counts as fresh, as for GitHub and Apple.
    url: (s, nonce) => buildGoogleAuthUrl(s, nonce, { selectAccount: true }),
  },
  // GitHub and Apple offer no re-authentication request, and nor does Google: a silent provider session is accepted (R154 known limit).
  apple: { configured: () => isSignInProviderConfigured('apple'), url: (s, nonce) => buildAppleAuthUrl(s, nonce) },
};

async function sweep(): Promise<void> {
  try { await sweepFreshSignIns(db); } catch (err) { Sentry.captureException(err); }
}

/** Mount the sign-in legs when the registration switch or the legs' own switch is on; the switches are read once, at mount. */
export function mountFreshSignInRoutes(
  app: Express,
  limits: { emailSendPerIpRateLimit: RequestHandler; emailRecipientRateLimit: RequestHandler },
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!freshSignInSurface(env).served) return;
  const limiter = rateLimit({
    windowMs: 60_000, limit: FRESH_SIGN_IN_RATE_LIMIT_PER_MINUTE, standardHeaders: false, legacyHeaders: false,
    handler: (_req, res) => { res.status(429).end(); },
  });
  const json = express.json({ limit: '4kb' });
  const form = express.urlencoded({ extended: false, limit: '4kb' });

  app.post('/passkeys/sign-in/:provider/start', limiter, form, async (req: Request, res: Response) => {
    try {
      const provider = req.params.provider as LoginProvider;
      const leg = legStepOf((req.body as { next?: unknown } | undefined)?.next, env);
      if (!Object.hasOwn(PROVIDERS, provider) || !originAllowed(req) || !PROVIDERS[provider].configured() || !leg) {
        return void refuseJson(res);
      }
      await sweep();
      const ceremonyNonceHash = issueCeremonyBrowser(req, res);
      rememberNextPage(req, res, leg.page);
      const ceremonyStep = leg.step ?? undefined;
      const state = randomBytes(16).toString('hex');
      // #2204: Google and Apple get an OIDC nonce on this leg too (GitHub has no ID token).
      const { nonce, nonceHash } = mintProviderNonce();
      await createPendingLoginState(state, provider === 'github'
        ? { provider, data: { redirect: '/', ceremonyNonceHash, ceremonyStep } }
        : { provider, data: { redirect: '/', ceremonyNonceHash, ceremonyStep, providerNonceHash: nonceHash } });
      res.status(303).set('Cache-Control', 'no-store').location(PROVIDERS[provider].url(state, nonce)).end();
    } catch (err) {
      Sentry.captureException(err);
      res.removeHeader('Set-Cookie');
      refuseJson(res);
    }
  });

  // Validate before the shared limiters, so they only ever count a request that will look a user up
  // (the `validateEmailSendRequest` ordering, #560). The step depends on no user, so refusing it here tells nothing about one.
  const validateEmailLeg: RequestHandler = (req, res, next) => {
    const email = (req.body as { email?: unknown } | undefined)?.email;
    const leg = legStepOf((req.body as { next?: unknown } | undefined)?.next, env);
    if (!originAllowed(req) || !leg || (leg.step !== null && EMAIL_LEG_REFUSED_STEPS.has(leg.step))) return void refuseJson(res);
    res.locals.leg = leg;
    if (typeof email !== 'string' || !email.trim() || email.trim().length > EMAIL_MAX_LENGTH || !email.includes('@')) {
      return void res.status(400).json({ error: 'Email is required' });
    }
    next();
  };

  app.post('/passkeys/sign-in/email', json, validateEmailLeg, limits.emailSendPerIpRateLimit, limits.emailRecipientRateLimit,
    async (req: Request, res: Response) => {
      const email = String((req.body as { email: string }).email).trim().toLowerCase();
      const leg = res.locals.leg as NonNullable<ReturnType<typeof legStepOf>>;
      const browserNonceHash = issueCeremonyBrowser(req, res);
      rememberNextPage(req, res, leg.page);
      try {
        await sweep();
        const user = await db.user.findFirst({
          where: { email, deletedAt: null }, select: { id: true, email: true, registrySuspendedAt: true, localSuspendedAt: true },
        });
        // amalit-server#9738: a suspended person gets no link, and the same answer as anyone.
        if (user?.email && !isSuspendedHere(user)) {
          // #7110 (Jill, #7153): no leg for a link that can never be sent.
          if (!isEmailSenderConfigured()) throw new Error('mail sender is not configured');
          const { token } = await startEmailSignIn(db, { userId: user.id, browserNonceHash, requestedFor: leg.step });
          const baseUrl = getProjectBaseUrl();
          await sendCeremonySignInLink(user.email, `${baseUrl}${FRESH_SIGN_IN_EMAIL_VERIFY_PATH}?token=${token}`, purposeOf(leg.page));
        }
      } catch (err) {
        // Same answer either way: a failure only for known addresses would be an enumeration oracle.
        Sentry.captureException(err);
      }
      res.status(200).set('Cache-Control', 'no-store').json({ ok: true });
    });

  // Renders only, and carries no secret: the leg id is in the cookie, which the POST below will carry.
  app.get(FRESH_SIGN_IN_CONFIRM_PATH, (req, res) => { confirmFormPage(res, nextPageOf(cookieValue(req, CEREMONY_NEXT_COOKIE))); });

  // Renders only: the token is spent by the confirming POST, so a mail scanner's GET spends nothing.
  app.get(FRESH_SIGN_IN_EMAIL_VERIFY_PATH, (req, res) => {
    const token = req.query.token;
    const next = nextPageOf(cookieValue(req, CEREMONY_NEXT_COOKIE));
    if (typeof token !== 'string' || !LEG_SECRET.test(token)) return void refusePage(res, 400, next);
    confirmFormPage(res, next, token);
  });

  app.post(FRESH_SIGN_IN_CONFIRM_PATH, limiter, form, async (req: Request, res: Response) => {
    try {
      // The leg cookie is single-purpose: clear it whatever the outcome.
      const legCookie = cookieValue(req, CEREMONY_LEG_COOKIE);
      if (legCookie) clearRenamedCookie(res, CEREMONY_LEG_COOKIE, cookieOptions(req, FRESH_SIGN_IN_CONFIRM_PATH));
      const token = (req.body as { token?: unknown } | undefined)?.token;
      // An emailed token arrives in the form; an IdP leg id only in its cookie. No URL or form fallback for an IdP leg.
      const [secret, channel] = token !== undefined ? [token, 'email' as const] : [legCookie, 'idp' as const];
      const next = nextPageOf(cookieValue(req, CEREMONY_NEXT_COOKIE));
      const previous = cookieValue(req, CEREMONY_BROWSER_PREV_COOKIE);
      // amalit-server#8429: the current binding first, then the one it replaced (a link sent before a second "Send
      // link"). Both are bindings this server minted for this browser; the leg must still match one of them.
      const candidates = [cookieValue(req), previous].filter((v): v is string => typeof v === 'string' && LEG_SECRET.test(v));
      if (!originAllowed(req) || candidates.length === 0 || typeof secret !== 'string' || !LEG_SECRET.test(secret)) return void refusePage(res, 403, next);
      let confirmedWith: string | null = null;
      for (const nonce of candidates) {
        if (await confirmFreshSignIn(db, { legSecret: secret, browserNonceHash: sha256Hex(nonce), channel })) { confirmedWith = nonce; break; }
      }
      if (!confirmedWith) return void refusePage(res, 403, next);
      // Only a confirm that succeeded forgets the earlier binding, whichever binding it matched: a refused one leaves both
      // for the right link (#8640 F3).
      if (previous) clearRenamedCookie(res, CEREMONY_BROWSER_PREV_COOKIE, cookieOptions(req, FRESH_SIGN_IN_CONFIRM_PATH));
      // Renew the binding from Confirm (amalit-server#8429): the email's wait no longer eats the 10 minutes.
      setRenamedCookie(res, CEREMONY_BROWSER_COOKIE, confirmedWith, { ...cookieOptions(req), maxAge: CEREMONY_BROWSER_CONFIRMED_TTL_SECONDS * 1000 });
      if (next !== null) setRenamedCookie(res, CEREMONY_NEXT_COOKIE, next, { ...cookieOptions(req), maxAge: CEREMONY_BROWSER_CONFIRMED_TTL_SECONDS * 1000 });
      const step = CEREMONY_LINK_NEXT_STEP[purposeOf(next)];
      // No served page to lead to (#9063): the person goes back to the page that asked, in this same browser.
      res.status(200).set(PAGE_HEADERS).type('html').send(page('Confirmed',
        `<h1>Confirmed</h1><p>${step ? `Now ${step}` : 'Go back to the page that asked you to confirm'}, in this browser, within the next 10 minutes.</p>${next === 'sign-in' ? '\n<p>You aren\'t signed in yet: add your passkey, then continue signing in.</p>' : ''}${nextButton('Continue', next)}`));
    } catch (err) {
      Sentry.captureException(err);
      refusePage(res);
    }
  });
}
