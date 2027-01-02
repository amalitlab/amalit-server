/**
 * amalit-server#8932 (S8a, item 2): where a person lands with a link from another server, `https://<this server>/auth/link#<token>`.
 *
 * - `GET /auth/link`: one page, the same for every request (on an island, one other page, the same for every request). Its script reads
 *   the token from the fragment, takes the fragment out of the address at once, keeps the token in `sessionStorage` for the provider
 *   round trip of S8b, posts it to the start route and asks the person to confirm. It is the first page that reads `location.hash`.
 * - `POST /auth/link/start` `{ link }`: {@link acceptLinkStart}. 200 with its summary, or `{ error: { code } }`: 400 for `LINK_REFUSED`
 *   and `LINK_HANDLE_TAKEN_HERE`, 503 for `REGISTRY_UNAVAILABLE`. Limited per client address.
 * - `POST /auth/link/cancel` `{ link, ceremony }`: removes the pending row when both hashes match; 204 always.
 * - `POST /auth/link/proof` `{ link, ceremony }` (amalit-server#8933, S8b): for a link whose proof is Google, GitHub or Apple (Apple only
 *   with this server's own team), answers `{ redirect }`, the provider's address for the proof-only leg (`auth`'s `linkProof.ts`); the
 *   leg comes back to `/auth/link?resume=1`. 400 `LINK_REFUSED` otherwise.
 * - `POST /auth/link/complete` `{ link, ceremony }` (S8b): {@link completeLink}. 200 `{ result, next }`; `next` is the portal's
 *   ordinary sign-in with the proven provider, built here from the portal's origin, with no code or token in it (Xan's ruling on
 *   question 1, #8933 8297413599): no session and no handoff code is issued. 400 with the refusal's code.
 *
 * No session and no cookie is read or set: a cross-site caller gains nothing. The token travels in the fragment, then in a POST body,
 * and no route here logs a body. The path is under `/auth/` because the plan gives it (S7 builds links to it); the code is `fed`'s,
 * mounted by the composition after `auth`'s routes, because `auth` may not import `fed`.
 */
import type { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { db } from '../../../shared/integrations/db/client.js';
import { respondInternalFault } from '../../../shared/lib/internalFault.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { ceremonyShell } from '../../auth/api/ceremonyShell.js';
import { getPortalBaseUrl } from '../../../shared/lib/portalUrl.js';
import { LinkProofUnavailable, startLinkProofLeg, type LinkProofProvider } from '../../auth/lib/registry/linkProof.js';
import { AcceptLinkRefused, acceptLinkStart, cancelLinkStart, findPendingForCeremony } from '../lib/acceptLinkStart.js';
import { CompleteLinkRefused, completeLink } from '../lib/completeLink.js';
import { appleTeam } from '../lib/linkOptions.js';

export const LINK_PAGE_PATH = '/auth/link';
/** **Choice (not in the plan):** the number. Ten starts in 15 minutes per client address, as the fresh sign-in limits its own. */
export const LINK_START_LIMIT = 10;
export const LINK_START_WINDOW_MS = 15 * 60_000;

const HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const PAGE = ceremonyShell({
  title: 'Create your account from a link',
  scriptSrc: `${LINK_PAGE_PATH}/link.js`,
  body: '<h1 id="title" tabindex="-1">Create your account from a link</h1><noscript>This page needs JavaScript to read the link.</noscript>'
    + '<div id="ask" hidden><p>Create your account <strong id="handle"></strong> on this server, coming from <strong id="issuer"></strong>?</p>'
    + '<button id="continue">Continue</button> <button id="cancel">Cancel</button></div><p id="status" role="status" aria-live="polite"></p>',
});

const ISLAND_PAGE = ceremonyShell({
  title: 'Account links are not accepted here',
  body: '<h1>Account links are not accepted here</h1><p>This server does not take accounts from other servers. Nothing was sent anywhere.</p>',
});

/**
 * The page's script. The fragment leaves the address before anything else runs and before any request; the token then lives only in
 * this tab's `sessionStorage`, and is removed when the ceremony ends or is cancelled. On a refusal with its code the page forgets the
 * link and asks for a new one; a limit, a fault or a lost connection keeps it, so a reload tries again (#10110 BLIND F6). Not every refusal uses the id up: it is recorded as used only once check 2 has run.
 */
export const LINK_PAGE_SCRIPT = `(()=>{
const KEY='amalit.link',CEREMONY='amalit.link.ceremony';
const hash=location.hash.length>1?location.hash.slice(1):'';
if(hash){history.replaceState(null,'',location.pathname+location.search);try{sessionStorage.setItem(KEY,hash);}catch(e){}}
let link=hash;if(!link){try{link=sessionStorage.getItem(KEY)||'';}catch(e){}}
const $=id=>document.getElementById(id),status=$('status'),ask=$('ask'),go=$('continue'),cancel=$('cancel');
const forget=()=>{try{sessionStorage.removeItem(KEY);sessionStorage.removeItem(CEREMONY);}catch(e){}};
const messages={LINK_PROOF_FAILED:'The account you signed in with is not the one this link was made for. Ask for a new link on the server you came from.',LINK_SIGN_IN_IN_USE:'That sign-in already belongs to another account on this server, so no account was created. Ask this server\'s admin for help.',LINK_REFUSED:'This link cannot be used here. Ask for a new link on the server you came from.',LINK_HANDLE_TAKEN_HERE:'This name is already used on this server, so the account cannot be created here. This server\\'s admin has been told.',REGISTRY_UNAVAILABLE:'This server cannot check the link right now. Ask for a new link on the server you came from, and try again later.',RATE_LIMITED:'Too many tries from here. Wait a few minutes, then reload this page.',RETRY:'Something went wrong on this server. Reload this page to try again.'};
// The link and the ceremony are forgotten only on an answer that is final (a result, or a refusal with its code); a limit, a fault or
// a lost connection keeps them, so a reload tries again (#10110 BLIND F6).
const final=r=>r.ok||r.status===400;
const failed=(r,out)=>r.status===400?messages[out&&out.error&&out.error.code]||messages.LINK_REFUSED:r.status===429?messages.RATE_LIMITED:messages.RETRY;
if(!link){status.textContent='There is no link to accept. Open the link from the server you came from again.';return;}
const post=(path,body)=>fetch('${LINK_PAGE_PATH}/'+path,{method:'POST',credentials:'omit',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const done={created:'Your account is created. Sign in with the account you just used.',updated:'Your account here is up to date. Sign in as usual.',unchanged:'Your account here was not changed. Sign in as usual.'};
if(new URLSearchParams(location.search).get('resume')==='1'){
 let ceremony='';try{ceremony=sessionStorage.getItem(CEREMONY)||'';}catch(e){}
 post('complete',{link,ceremony}).then(async r=>{
  const out=await r.json().catch(()=>({}));if(final(r))forget();
  if(!r.ok){status.textContent=failed(r,out);return;}
  status.textContent=done[out.result]||done.updated;
  if(out.next){const a=document.createElement('a');a.href=out.next;a.textContent='Sign in';status.append(' ',a);}
 }).catch(()=>{status.textContent=messages.RETRY;});
 return;
}
post('start',{link}).then(async r=>{
 const out=await r.json().catch(()=>({}));
 if(!r.ok){if(final(r))forget();status.textContent=failed(r,out);return;}
 try{sessionStorage.setItem(CEREMONY,out.ceremony);}catch(e){}
 $('handle').textContent=out.handle;$('issuer').textContent=(out.issuer&&(out.issuer.url||out.issuer.id))||'';
 ask.hidden=false;go.focus();
 go.onclick=async()=>{go.disabled=true;cancel.disabled=true;
  const r=await post('proof',{link,ceremony:out.ceremony}).catch(()=>null);const next=r&&r.ok?await r.json().catch(()=>({})):null;
  if(next&&typeof next.redirect==='string'){location.assign(next.redirect);return;}
  if(r&&final(r))forget();ask.hidden=true;status.textContent=r?failed(r,{}):messages.RETRY;};
 cancel.onclick=async()=>{cancel.disabled=true;go.disabled=true;try{await post('cancel',{link,ceremony:out.ceremony});}catch(e){}forget();ask.hidden=true;status.textContent='Cancelled. No account was created.';};
}).catch(()=>{status.textContent=messages.RETRY;});
})();`;

const STATUS: Record<AcceptLinkRefused['code'], number> = { LINK_REFUSED: 400, LINK_HANDLE_TAKEN_HERE: 400, REGISTRY_UNAVAILABLE: 503 };

async function handleStart(req: Request, res: Response): Promise<void> {
  res.set(HEADERS);
  try {
    res.status(200).json(await acceptLinkStart(db, (req.body as { link?: unknown } | undefined)?.link));
  } catch (error) {
    if (error instanceof AcceptLinkRefused) {
      res.status(STATUS[error.code]).json({ error: { code: error.code } });
      return;
    }
    // Never the error's text: it is this server's own fault, logged with its request id, never with the body.
    respondInternalFault(res, 'fed-link-start', new Error('Accepting a link failed.'));
  }
}

const COMPLETE_STATUS: Record<CompleteLinkRefused['code'], number> = {
  LINK_REFUSED: 400, LINK_PROOF_FAILED: 400, LINK_SIGN_IN_IN_USE: 400, LINK_HANDLE_TAKEN_HERE: 400,
};

/** The portal's ordinary sign-in for the proven provider, or null when no portal is configured. No code or token in it. */
export function portalSignInFor(provider: LinkProofProvider): string | null {
  const base = getPortalBaseUrl();
  return base ? `${base.replace(/\/+$/, '')}/auth/start/${provider}` : null;
}

async function handleProof(req: Request, res: Response): Promise<void> {
  res.set(HEADERS);
  const body = req.body as { link?: unknown; ceremony?: unknown } | undefined;
  try {
    const pending = await findPendingForCeremony(db, body?.link, body?.ceremony);
    const method = pending?.method;
    // Apple only with this server's own team: check 8 asserted it; asserted again here.
    if (!pending || (method !== 'google' && method !== 'github' && method !== 'apple')
      || (method === 'apple' && (!appleTeam() || pending.team !== appleTeam()))) {
      res.status(400).json({ error: { code: 'LINK_REFUSED' } });
      return;
    }
    res.status(200).json(await startLinkProofLeg({ provider: method, ceremonyHash: pending.ceremonyHash }));
  } catch (error) {
    if (error instanceof LinkProofUnavailable) {
      res.status(400).json({ error: { code: 'LINK_REFUSED' } });
      return;
    }
    respondInternalFault(res, 'fed-link-proof', new Error('Starting the proof failed.'));
  }
}

async function handleComplete(req: Request, res: Response): Promise<void> {
  res.set(HEADERS);
  const body = req.body as { link?: unknown; ceremony?: unknown } | undefined;
  try {
    const out = await completeLink(db, { link: body?.link, ceremony: body?.ceremony });
    res.status(200).json({ result: out.result, next: portalSignInFor(out.provider) });
  } catch (error) {
    if (error instanceof CompleteLinkRefused) {
      res.status(COMPLETE_STATUS[error.code]).json({ error: { code: error.code } });
      return;
    }
    respondInternalFault(res, 'fed-link-complete', new Error('Completing a link failed.'));
  }
}

async function handleCancel(req: Request, res: Response): Promise<void> {
  res.set(HEADERS);
  const body = req.body as { link?: unknown; ceremony?: unknown } | undefined;
  try {
    await cancelLinkStart(db, body?.link, body?.ceremony);
  } catch {
    // 204 always: a cancel that could not run leaves a row the sweep removes when the link expires.
  }
  res.status(204).end();
}

export function mountLinkRoutes(app: Express): void {
  const pages = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: false, legacyHeaders: false });
  // The start, the proof and the complete each get their own limiter of this size (a new store each: express-rate-limit refuses a
  // shared one).
  const linkLimiter = () => rateLimit({
    windowMs: LINK_START_WINDOW_MS, limit: LINK_START_LIMIT, standardHeaders: false, legacyHeaders: false,
    handler: (_req, res) => { res.set(HEADERS).status(429).json({ error: { code: 'RATE_LIMITED' } }); },
  });
  const starts = linkLimiter();
  app.get(`${LINK_PAGE_PATH}/link.js`, pages, (_req, res) => { res.set(HEADERS).type('application/javascript').send(LINK_PAGE_SCRIPT); });
  app.get(LINK_PAGE_PATH, pages, (_req, res) => { res.set(HEADERS).type('html').send(activeRegistryConfig() ? PAGE : ISLAND_PAGE); });
  app.post(`${LINK_PAGE_PATH}/start`, starts, (req, res) => { void handleStart(req, res); });
  app.post(`${LINK_PAGE_PATH}/cancel`, pages, (req, res) => { void handleCancel(req, res); });
  // S8b: limited like the start route, each with its own budget.
  const proofs = linkLimiter();
  const completes = linkLimiter();
  app.post(`${LINK_PAGE_PATH}/proof`, proofs, (req, res) => { void handleProof(req, res); });
  app.post(`${LINK_PAGE_PATH}/complete`, completes, (req, res) => { void handleComplete(req, res); });
}
