/**
 * amalit-server#9061 (hrn:node:hadronmemory.com:specs:cor:aut:030:01, cor:aut:040:09): the server-hosted pages that
 * connect a provider sign-in to an account and remove one. The portal links to them with `account=<id>` and
 * `return=account`; `serverInfo.signInPages` holds their addresses. There is no mutation for either act.
 *
 * - **Who.** The account is the one whose fresh sign-in this browser holds (the Strict ceremony cookie). No bearer
 *   credential, cookie session or request field names the user, so an App key, a worker session, a run or an admin
 *   acting for someone cannot reach an act. `account` is only a check: a page refuses when it differs.
 * - **Connect** is three steps, all bound to the browser that starts: the confirming POST spends the fresh sign-in and
 *   leaves for the provider under a new browser binding; the provider's callback records which account came back and
 *   attaches nothing; a second same-origin POST, which shows that account first, attaches it.
 * - **Disconnect** is one confirming POST; whether another way in remains is judged in the removal's transaction.
 * - A page changes nothing on a GET. Return goes only to the configured portal's account page, with a closed code.
 *
 * Mounted only while the fresh sign-in is (`mountFreshSignInRoutes`).
 */
import { createHash, randomBytes } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import * as Sentry from '@sentry/node';
import { db } from '../../../shared/integrations/db/client.js';
import { brandNameHtml } from '../../../shared/lib/brandName.js';
import { getPortalBaseUrl } from '../../../shared/lib/portalUrl.js';
import { readRenamedCookie, setRenamedCookie, clearRenamedCookie, type RenamedCookie } from '../../../shared/lib/renamedRequestNames.js';
import { buildAppleAuthUrl } from '../auth/apple.js';
import { buildAuthUrl } from '../auth/github.js';
import { buildGoogleAuthUrl } from '../auth/google.js';
import { createPendingLoginState } from '../auth/pendingLoginState.js';
import { mintProviderNonce } from '../auth/providerNonce.js';
import { peekFreshSignInUser } from '../lib/passkeys/freshSignIn.js';
import { freshSignInSurface } from '../lib/signing/surface.js';
import {
  beginConnect, disconnectSignIn, finishConnect, recordConnectCallback, type ConnectProvider, type SignInLinkRefusal,
} from '../lib/signIns/signInLinks.js';
import { anotherWayIn, connectableProviders } from '../lib/signIns/waysIn.js';
import { connectedSignIns, signInIsEnough, strongSignIns } from '../lib/signIns/strongSignIns.js';
import { LINK_PROVIDERS, type LinkProvider } from '../lib/signIns/records.js';
import { isSignInProviderConfigured } from '../auth/signInProviders.js';
import { LAST_WAY_IN_REASON } from '../lib/signIns/mySignIns.js';
import { send, signInForms } from './ceremonyClientPages.js';
import { sendPage } from './ceremonyPages.js';
import { escapeText as escapeHtml } from './ceremonyShell.js';
import {
  CEREMONY_BROWSER_COOKIE, CEREMONY_BROWSER_TTL_SECONDS, CEREMONY_LEG_COOKIE, clearCeremonyBrowserCookie, cookieOptions,
  originAllowed, type NextPage,
} from './freshSignInRoutes.js';

export const SIGN_IN_PAGES_PATH = '/passkeys/sign-ins';
/** The account the portal showed when it linked here. A check only. */
const ACCOUNT_COOKIE = 'amalit_sign_in_account';
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LEG_SECRET = /^[A-Za-z0-9_-]{43}$/;
const LABEL = { apple: 'Apple', google: 'Google', github: 'GitHub' } as const;
const sha256Hex = (v: string) => createHash('sha256').update(v).digest('hex');

/** The closed set of results the portal's account page is told. */
export type SignInPageResult =
  | 'connected' | 'disconnected' | 'account_mismatch' | 'fresh_sign_in_required' | 'not_connected' | 'last_way_in'
  | 'already_connected' | 'provider_account_taken' | 'failed';

const RESULT_OF: Record<SignInLinkRefusal, SignInPageResult> = {
  FRESH_SIGN_IN_REQUIRED: 'fresh_sign_in_required', NOT_CONNECTED: 'not_connected', LAST_WAY_IN: 'last_way_in',
  ALREADY_CONNECTED: 'already_connected', PROVIDER_ACCOUNT_TAKEN: 'provider_account_taken',
};

function resultText(result: SignInPageResult, provider: LinkProvider): string {
  const name = LABEL[provider];
  const texts: Record<SignInPageResult, string> = {
    connected: `${name} now signs in to your account.`,
    disconnected: `${name} no longer signs in to your account. Your email address is unchanged.`,
    account_mismatch: 'You confirmed a different account from the one open in account settings. Nothing was changed. To confirm again, go back to account settings and confirm with the account that is open there.',
    fresh_sign_in_required: 'That confirmation is used up or too old. Nothing was changed. Start again from account settings.',
    not_connected: `${name} is not connected to this account.`,
    last_way_in: LAST_WAY_IN_REASON,
    already_connected: `This account already has a ${name} sign-in.`,
    provider_account_taken: `This ${name} account already signs in to another ${brandNameHtml()} account. Sign in with it and delete that account, or disconnect ${name} there, then add it here.`,
    failed: 'Something went wrong. Check account settings before you try again.',
  };
  return texts[result];
}

function backLink(result?: SignInPageResult, provider?: LinkProvider): string {
  const portal = getPortalBaseUrl();
  if (!portal) return '';
  const query = result ? `?signIn=${result}&amp;provider=${provider}` : '';
  // A refusal that asks the person to try again says so on the link (a verb, not only a place; amalit-server#10045).
  const label = result === 'account_mismatch' ? 'Go back and confirm again' : result ? 'Back to account settings' : 'Cancel';
  return `<p><a class="button" href="${portal}/app/account${query}">${label}</a></p>`;
}

function resultPage(res: Response, result: SignInPageResult, provider: LinkProvider): void {
  const ok = result === 'connected' || result === 'disconnected';
  sendPage(res, ok ? 200 : 403, ok ? 'Done' : 'Not changed',
    `<h1>${ok ? 'Done' : 'Not changed'}</h1><p role="status">${resultText(result, provider)}</p>\n${backLink(result, provider)}`);
}

function accountCookie(req: Request): string | null {
  const value = readRenamedCookie(req, ACCOUNT_COOKIE);
  return value && ACCOUNT_ID.test(value) ? value : null;
}

function browserHash(req: Request, name: RenamedCookie = CEREMONY_BROWSER_COOKIE): string | null {
  const raw = readRenamedCookie(req, name);
  return raw && LEG_SECRET.test(raw) ? sha256Hex(raw) : null;
}

/** `Add Google to @handle (email)`: the account a page is about to change. */
async function accountName(userId: string): Promise<string> {
  const user = await db.user.findFirstOrThrow({ where: { id: userId, deletedAt: null }, select: { handle: true, email: true } });
  return `<strong>@${escapeHtml(user.handle)}</strong>${user.email ? ` (${escapeHtml(user.email)})` : ''}`;
}

/**
 * Which providers each step's page is served for. Connect: those that can be connected now. Disconnect: every provider,
 * whether or not it can be connected or is configured here, so a sign-in an account holds can always be removed.
 */
const SERVED = {
  connect: (): readonly LinkProvider[] => connectableProviders(),
  disconnect: (): readonly LinkProvider[] => (freshSignInSurface().served ? LINK_PROVIDERS : []),
};

/**
 * After a fresh sign-in that is not strong enough (QAJS): only the account's providers that are, and whom to ask if none
 * of them works. Shown only once the person has proved the account, so no id can be asked about.
 */
function ownProvidersOnly(res: Response, title: string, next: NextPage, own: readonly LinkProvider[]): void {
  send(res, title, `<main data-page="sign-ins">
<h1>${title}</h1>
<p>That sign-in isn't enough to change this account. Confirm with one of these.</p>
<div class="signin">
${own.filter(isSignInProviderConfigured).map((p) => `<form method="post" action="/passkeys/sign-in/${p}/start"><input type="hidden" name="next" value="${next}"><button type="submit">Confirm with ${LABEL[p]}</button></form>`).join('\n')}
</div>
<p class="hint">If none of these works any more, contact ${brandNameHtml()} support.</p>
${backLink()}
</main>`);
}

const notServed = (res: Response) => sendPage(res, 404, 'Not available',
  `<h1>Not available</h1><p>This sign-in can't be changed here.</p>\n${backLink()}`);

/**
 * The provider callback's branch for a connection. False when the browser binding belongs to none, so the caller reads
 * it as a sign-in leg. Otherwise the response is written here, and nothing is attached.
 */
export async function completeConnectCallback(
  req: Request,
  res: Response,
  input: { provider: ConnectProvider; ceremonyNonceHash: string; subject: string; label: string | null },
): Promise<boolean> {
  const back = await recordConnectCallback(db, {
    legBrowserNonceHash: input.ceremonyNonceHash, provider: input.provider, subject: input.subject,
  });
  if (back === 'NOT_A_LINK') return false;
  if (back === 'refused' || !freshSignInSurface().served) {
    resultPage(res, 'fresh_sign_in_required', input.provider);
    return true;
  }
  const path = `${SIGN_IN_PAGES_PATH}/connect/${input.provider}/confirm`;
  setRenamedCookie(res, CEREMONY_LEG_COOKIE, back.legSecret, { ...cookieOptions(req, path), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
  const name = LABEL[input.provider];
  // Rendered here rather than behind a redirect: the Strict cookies are not sent along a redirect that began at the
  // provider, and they are on the form's own POST.
  sendPage(res, 200, `Add ${name}`, `<h1>Add ${name} to your account</h1>
<p>Add the ${name} account ${input.label ? `<strong>${escapeHtml(input.label)}</strong>` : 'you just signed in with'} to ${await accountName(back.userId)}?
It will then sign in to this account.</p>
<form method="post" action="${path}"><button type="submit">Add it</button></form>
${backLink()}`);
  return true;
}

export function mountSignInLinkRoutes(app: Express, env: NodeJS.ProcessEnv = process.env): void {
  if (!freshSignInSurface(env).served) return;
  const limiter = rateLimit({
    windowMs: 60_000, limit: 30, standardHeaders: false, legacyHeaders: false,
    handler: (_req, res) => { res.status(429).end(); },
  });
  const form = express.urlencoded({ extended: false, limit: '4kb' });

  /** The checks every act shares: the origin, and a fresh sign-in of the account the portal showed. */
  const actor = async (req: Request, res: Response, step: 'connect' | 'disconnect', provider: LinkProvider) => {
    const hash = browserHash(req);
    // hadron-internal#302: only a fresh sign-in requested for this step and provider names the account here.
    const live = originAllowed(req) && hash ? await peekFreshSignInUser(db, { browserNonceHash: hash, purpose: `${step}:${provider}` }) : null;
    if (!live || !hash) return void resultPage(res, 'fresh_sign_in_required', provider);
    if (accountCookie(req) !== live.userId) return void resultPage(res, 'account_mismatch', provider);
    return { userId: live.userId, hash };
  };

  const handled = <P extends LinkProvider>(
    step: keyof typeof SERVED, name: string, run: (req: Request, res: Response, provider: P) => Promise<void>,
  ) =>
    async (req: Request, res: Response) => {
      const provider = SERVED[step]().find((p) => p === req.params.provider) as P | undefined;
      if (!provider) return void notServed(res);
      try {
        await run(req, res, provider);
      } catch (err) {
        Sentry.captureException(err);
        console.error(`[auth] sign-in page ${name} failed`);
        resultPage(res, 'failed', provider);
      }
    };

  for (const step of ['connect', 'disconnect'] as const) {
    app.get(`${SIGN_IN_PAGES_PATH}/${step}/:provider`, limiter, handled(step, step, async (req, res, provider) => {
      const asked = typeof req.query.account === 'string' && ACCOUNT_ID.test(req.query.account) ? req.query.account : null;
      // A missing id is refused like a wrong one. The cookie keeps it across the confirmation's round trip.
      if (!asked && !accountCookie(req)) return void resultPage(res, 'account_mismatch', provider);
      if (asked) {
        setRenamedCookie(res, ACCOUNT_COOKIE, asked, { ...cookieOptions(req, SIGN_IN_PAGES_PATH), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
      }
      const name = LABEL[provider];
      const title = step === 'connect' ? `Add ${name}` : `Remove ${name}`;
      const hash = browserHash(req);
      const live = hash ? await peekFreshSignInUser(db, { browserNonceHash: hash, purpose: `${step}:${provider}` }) : null;
      const user = live ? await db.user.findFirst({ where: { id: live.userId, deletedAt: null } }) : null;
      // While the account has a strong sign-in, only a strong one confirms a change (cor:aut:030:01).
      if (user && live && !await signInIsEnough(db, user, live.method)) {
        return void ownProvidersOnly(res, title, `${step}-${provider}` as NextPage, await strongSignIns(db, user));
      }
      if (!user) {
        return void send(res, title, `<main data-page="sign-ins">
<h1>${title}</h1>
<p>Confirm it's you first. The confirmation lasts 10 minutes and allows one change. An email link may not be enough if your account has a Google, Apple or GitHub sign-in.</p>
${signInForms(`${step}-${provider}` as NextPage)}
${backLink()}
</main>`);
      }
      const account = asked ?? accountCookie(req);
      if (account !== user.id) return void resultPage(res, 'account_mismatch', provider);
      const connected = connectedSignIns(user).includes(provider);
      if (step === 'connect' && connected) return void resultPage(res, 'already_connected', provider);
      if (step === 'disconnect' && !connected) return void resultPage(res, 'not_connected', provider);
      if (step === 'disconnect' && !anotherWayIn(user, provider)) return void resultPage(res, 'last_way_in', provider);
      const who = await accountName(user.id);
      send(res, title, `<main data-page="sign-ins">
<h1>${title}</h1>
<p>${step === 'connect'
    ? `Add a ${name} sign-in to ${who}. You will be sent to ${name}, then asked once more.`
    : `Remove the ${name} sign-in from ${who}. Your email address stays on the account, so an email link to it still signs you in. You stay signed in where you are.`}</p>
<form method="post" action="${SIGN_IN_PAGES_PATH}/${step}/${provider}"><button type="submit">${step === 'connect' ? `Continue to ${name}` : `Remove ${name}`}</button></form>
${backLink()}
</main>`);
    }));
  }

  app.post(`${SIGN_IN_PAGES_PATH}/disconnect/:provider`, limiter, form, handled('disconnect', 'disconnect', async (req, res, provider: LinkProvider) => {
    const who = await actor(req, res, 'disconnect', provider);
    if (!who) return;
    const done = await disconnectSignIn(db, { userId: who.userId, provider, browserNonceHash: who.hash });
    if ('refused' in done) return void resultPage(res, RESULT_OF[done.refused], provider);
    clearCeremonyBrowserCookie(req, res);
    resultPage(res, 'disconnected', provider);
  }));

  app.post(`${SIGN_IN_PAGES_PATH}/connect/:provider`, limiter, form, handled('connect', 'connect', async (req, res, provider: ConnectProvider) => {
    const who = await actor(req, res, 'connect', provider);
    if (!who) return;
    // A new binding for the provider round trip; the browser gets it only if the start succeeds.
    const nonce = randomBytes(32).toString('base64url');
    const legBrowserNonceHash = sha256Hex(nonce);
    const begun = await beginConnect(db, { userId: who.userId, provider, browserNonceHash: who.hash, legBrowserNonceHash });
    if ('refused' in begun) return void resultPage(res, RESULT_OF[begun.refused], provider);
    const state = randomBytes(16).toString('hex');
    // Google and Apple carry an OIDC nonce; GitHub has no ID token.
    const oidc = mintProviderNonce();
    await createPendingLoginState(state, provider === 'github'
      ? { provider, data: { redirect: '/', ceremonyNonceHash: legBrowserNonceHash } }
      : { provider, data: { redirect: '/', ceremonyNonceHash: legBrowserNonceHash, providerNonceHash: oidc.nonceHash } });
    setRenamedCookie(res, CEREMONY_BROWSER_COOKIE, nonce, { ...cookieOptions(req), maxAge: CEREMONY_BROWSER_TTL_SECONDS * 1000 });
    const url = provider === 'google' ? buildGoogleAuthUrl(state, oidc.nonce, { selectAccount: true })
      : provider === 'apple' ? buildAppleAuthUrl(state, oidc.nonce) : buildAuthUrl(state, { selectAccount: true });
    res.status(303).set('Cache-Control', 'no-store').location(url).end();
  }));

  app.post(`${SIGN_IN_PAGES_PATH}/connect/:provider/confirm`, limiter, form, handled('connect', 'confirm', async (req, res, provider: ConnectProvider) => {
    const legSecret = readRenamedCookie(req, CEREMONY_LEG_COOKIE);
    const legBrowserNonceHash = browserHash(req);
    if (!originAllowed(req) || !legBrowserNonceHash || !legSecret || !LEG_SECRET.test(legSecret)) {
      return void resultPage(res, 'fresh_sign_in_required', provider);
    }
    const done = await finishConnect(db, { legSecret, legBrowserNonceHash, provider });
    if ('refused' in done) return void resultPage(res, RESULT_OF[done.refused], provider);
    clearRenamedCookie(res, CEREMONY_LEG_COOKIE, cookieOptions(req, `${SIGN_IN_PAGES_PATH}/connect/${provider}/confirm`));
    clearCeremonyBrowserCookie(req, res);
    resultPage(res, 'connected', provider);
  }));
}

/** The page addresses `serverInfo` publishes: exactly the pages that are served. */
export function signInPages(baseUrl: string) {
  const connectable = SERVED.connect();
  return SERVED.disconnect().map((p) => ({
    provider: p.toUpperCase(),
    connectUrl: connectable.includes(p) ? `${baseUrl}${SIGN_IN_PAGES_PATH}/connect/${p}` : null,
    disconnectUrl: `${baseUrl}${SIGN_IN_PAGES_PATH}/disconnect/${p}`,
  }));
}
