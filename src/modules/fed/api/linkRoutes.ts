/**
 * amalit-server#8932 (S8a, item 2): where a person lands with a link from another server, `https://<this server>/auth/link#<token>`.
 *
 * - `GET /auth/link`: one page, the same for every request (on an island, one other page, the same for every request). Its script reads
 *   the token from the fragment, takes the fragment out of the address at once, keeps the token in `sessionStorage` for the provider
 *   round trip of S8b, posts it to the start route and asks the person to confirm. It is the first page that reads `location.hash`.
 * - `POST /auth/link/start` `{ link }`: {@link acceptLinkStart}. 200 with its summary, or `{ error: { code } }`: 400 for `LINK_REFUSED`
 *   and `LINK_HANDLE_TAKEN_HERE`, 503 for `REGISTRY_UNAVAILABLE`. Limited per client address.
 * - `POST /auth/link/cancel` `{ link, ceremony }`: removes the pending row when both hashes match; 204 always.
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
import { AcceptLinkRefused, acceptLinkStart, cancelLinkStart } from '../lib/acceptLinkStart.js';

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
 * this tab's `sessionStorage`, and is removed when the ceremony ends or is cancelled. On any refusal the page forgets the link and
 * asks for a new one. Not every refusal uses the id up: it is recorded as used only once check 2 has run.
 */
export const LINK_PAGE_SCRIPT = `(()=>{
const KEY='amalit.link',CEREMONY='amalit.link.ceremony';
const hash=location.hash.length>1?location.hash.slice(1):'';
if(hash){history.replaceState(null,'',location.pathname+location.search);try{sessionStorage.setItem(KEY,hash);}catch(e){}}
let link=hash;if(!link){try{link=sessionStorage.getItem(KEY)||'';}catch(e){}}
const $=id=>document.getElementById(id),status=$('status'),ask=$('ask'),go=$('continue'),cancel=$('cancel');
const forget=()=>{try{sessionStorage.removeItem(KEY);sessionStorage.removeItem(CEREMONY);}catch(e){}};
const messages={LINK_REFUSED:'This link cannot be used here. Ask for a new link on the server you came from.',LINK_HANDLE_TAKEN_HERE:'This name is already used on this server, so the account cannot be created here. This server\\'s admin has been told.',REGISTRY_UNAVAILABLE:'This server cannot check the link right now. Ask for a new link on the server you came from, and try again later.',RATE_LIMITED:'Too many tries from here. Wait a few minutes, then ask for a new link.'};
if(!link){status.textContent='There is no link to accept. Open the link from the server you came from again.';return;}
const post=(path,body)=>fetch('${LINK_PAGE_PATH}/'+path,{method:'POST',credentials:'omit',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
post('start',{link}).then(async r=>{
 const out=await r.json().catch(()=>({}));
 if(!r.ok){forget();status.textContent=messages[out&&out.error&&out.error.code]||messages.LINK_REFUSED;return;}
 try{sessionStorage.setItem(CEREMONY,out.ceremony);}catch(e){}
 $('handle').textContent=out.handle;$('issuer').textContent=(out.issuer&&(out.issuer.url||out.issuer.id))||'';
 ask.hidden=false;go.focus();
 go.onclick=()=>{go.disabled=true;status.textContent='The next step is not available on this server yet.';};
 cancel.onclick=async()=>{cancel.disabled=true;go.disabled=true;try{await post('cancel',{link,ceremony:out.ceremony});}catch(e){}forget();ask.hidden=true;status.textContent='Cancelled. No account was created.';};
}).catch(()=>{forget();status.textContent=messages.REGISTRY_UNAVAILABLE;});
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
  const starts = rateLimit({
    windowMs: LINK_START_WINDOW_MS, limit: LINK_START_LIMIT, standardHeaders: false, legacyHeaders: false,
    handler: (_req, res) => { res.set(HEADERS).status(429).json({ error: { code: 'RATE_LIMITED' } }); },
  });
  app.get(`${LINK_PAGE_PATH}/link.js`, pages, (_req, res) => { res.set(HEADERS).type('application/javascript').send(LINK_PAGE_SCRIPT); });
  app.get(LINK_PAGE_PATH, pages, (_req, res) => { res.set(HEADERS).type('html').send(activeRegistryConfig() ? PAGE : ISLAND_PAGE); });
  app.post(`${LINK_PAGE_PATH}/start`, starts, (req, res) => { void handleStart(req, res); });
  app.post(`${LINK_PAGE_PATH}/cancel`, pages, (req, res) => { void handleCancel(req, res); });
}
