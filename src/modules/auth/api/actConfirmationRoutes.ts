/**
 * #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040, hrn:node:hadronmemory.com:specs:cor:sec:070:02): the server-hosted
 * page where a person confirms a staged act with their own passkey. Static shell, proof before any detail, then one
 * assertion that completes the act; a minted key or an invitation's slug is shown once, here, and never again.
 * Mounted only where both passkey switches are on: off means no route, not a different refusal.
 */
import { createHash, randomBytes } from 'node:crypto';
import express, { type Express, type Request } from 'express';
import rateLimit from 'express-rate-limit';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { respondInternalFault } from '../../../shared/lib/internalFault.js';
import { ceremonyShell } from './ceremonyShell.js';
import { passkeyRpId, signingCeremonyOrigins } from '../lib/signing/config.js';
import { ACT_CONFIRMATION_PATH as PATH, actConfirmationEnabled, ActConfirmationRefused } from '../lib/actConfirmation/requests.js';
import { openActProof, proveAct, completeAct } from './actConfirmationCeremony.js';
import { readRenamedCookie, setRenamedCookie } from '../../../shared/lib/renamedRequestNames.js';

const COOKIE = 'amalit_act_confirmation';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" };
// A single-use secret wraps inside the card at any width and selects whole (#7225 UX P2 2).
const SHELL = ceremonyShell({ title: 'Confirm with your passkey', scriptSrc: `${PATH}/ceremony.js`,
  extraCss: '#once{display:block;overflow-wrap:anywhere;word-break:break-all;user-select:all}',
  body: '<h1 id="title" tabindex="-1">Confirm with your passkey</h1><p>Confirm it is you with your passkey to see what you asked to do. Nothing happens until you approve it.</p><noscript>This page needs JavaScript to use your passkey.</noscript><button id="start">Use passkey</button><div id="review" hidden></div><div id="result" hidden></div><p id="status" role="status" aria-live="polite"></p>' });

/**
 * The page's codes and its words for them; any other refusal reads as the generic line. A time the page cannot read (an
 * unparsable `windowEndsAt`) falls back to the code's generic line, never a thrown RangeError (#7240).
 */
const SCRIPT = `(()=>{
const $=id=>document.getElementById(id),status=$('status'),review=$('review'),result=$('result'),start=$('start');
const id=location.pathname.split('/').filter(Boolean).pop();
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const bytes=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const when=iso=>{const d=new Date(iso);return isNaN(d.getTime())?null:new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'long'}).format(d);};
const messages={PASSKEY_COOLING_OFF:'This passkey was added recently and is still in its waiting period. Nothing was changed. Approve again once the waiting period ends.',ACT_CONFIRMATION_EXPIRED:'This request expired. Ask again where you started.',ACT_CONFIRMATION_STALE:'Something changed since you asked. Ask again where you started.',SOLE_ORG_OWNER:'You are the only owner of an organization. Make someone else an owner first, then ask again.',CONFLICT:'This can no longer be done as asked. Ask again where you started.',FORBIDDEN:'You can no longer do this.',ACT_CONFIRMATION_REFUSED:'This could not be confirmed. Start again from the link.',NOT_FOUND:'This can no longer be done as asked. Ask again where you started.'};
const terminal=e=>['ACT_CONFIRMATION_EXPIRED','ACT_CONFIRMATION_STALE','ACT_CONFIRMATION_REFUSED','SOLE_ORG_OWNER','CONFLICT','NOT_FOUND'].includes(e.code);
const cancelled=e=>e.name==='NotAllowedError'||e.name==='AbortError';
const coolingOff=e=>'This passkey was added recently and is still in its waiting period, which ends '+when(e.windowEndsAt)+'. Nothing was changed. Approve again after that; if this request has expired by then, ask again where you started.';
const errorText=e=>cancelled(e)?'The passkey step was cancelled or did not complete. Try again when you are ready.':e.code==='PASSKEY_COOLING_OFF'&&when(e.windowEndsAt)?coolingOff(e):messages[e.code]||'This could not be confirmed. Try again, or ask again where you started.';
const post=async(p,body)=>{
 const r=await fetch('${PATH}/'+encodeURIComponent(id)+'/'+p,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})});
 const out=await r.json();if(!r.ok){const e=new Error('Refused');e.code=out.code;e.windowEndsAt=out.windowEndsAt;e.status=r.status;throw e;}return out;
};
const assert=async opt=>{
 const c=await navigator.credentials.get({publicKey:{challenge:bytes(opt.challenge),rpId:opt.rpId,userVerification:'required',timeout:120000}});
 if(!c)throw Object.assign(new Error('Prompt closed'),{name:'NotAllowedError'});
 return{ceremonyId:opt.ceremonyId,credentialId:b64(c.rawId),authenticatorData:b64(c.response.authenticatorData),clientDataJson:b64(c.response.clientDataJSON),signature:b64(c.response.signature)};
};
const endedText=state=>({completed:'This was already confirmed. A key or invitation shown then is not shown again.',expired:'This request expired. Ask again where you started.'})[state]||'This request is no longer available.';
const showOnce=(label,value,note)=>{
 result.hidden=false;result.replaceChildren();
 const p=document.createElement('p');p.textContent=label;const code=document.createElement('code');code.id='once';code.textContent=value;
 const n=document.createElement('p');n.textContent=note;result.append(p,code,n);
 if(navigator.clipboard){const copy=document.createElement('button');copy.textContent='Copy';copy.onclick=async()=>{try{await navigator.clipboard.writeText(value);status.textContent='Copied.';}catch{status.textContent='Could not copy. Select the text and copy it.';}};result.append(copy);}
};
start.onclick=async()=>{
 start.disabled=true;status.textContent='';
 try{
  const p=await post('proof/challenge');const out=await post('proof',await assert(p));
  if(out.outcome==='ended'){start.hidden=true;status.textContent=endedText(out.state);return;}
  start.hidden=true;review.hidden=false;review.replaceChildren();review.tabIndex=-1;
  const h=document.createElement('h2');h.textContent='Review before you approve';review.append(h);
  if(out.summary.note){const n=document.createElement('p');n.textContent=out.summary.note;review.append(n);}
  const dl=document.createElement('dl');
  const row=(label,value)=>{const dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=String(value);dl.append(dt,dd);};
  row('You asked to',out.summary.change);
  for(const [label,value] of out.summary.details)row(label,value);
  const expires=when(out.summary.expiresAt);if(expires)row('Request expires',expires);
  review.append(dl);
  if(out.summary.act==='ACCOUNT_DELETE'){const w=document.createElement('p');w.textContent='Deleting an account cannot be undone.';review.append(w);}
  const approve=document.createElement('button');approve.textContent='Approve with my passkey';review.append(approve);review.focus();
  approve.onclick=async()=>{
   approve.disabled=true;
   try{
    const done=await post('complete',await assert(out));review.replaceChildren();review.hidden=true;
    if(done.rawKey)showOnce('Your new API key:',done.rawKey,'Copy it now: it is shown only once and cannot be shown again.');
    else if(done.invitationSlug)showOnce('The invitation code:',done.invitationSlug,'Copy it now and send it to the person you invite: it is shown only once here.');
    status.textContent=out.summary.done||(done.act==='ACCOUNT_DELETE'?'The account was deleted.':'Done.');$('title').focus();
   }catch(e){status.textContent=errorText(e);approve.disabled=terminal(e);}
  };
 }catch(e){status.textContent=cancelled(e)?errorText(e):'The request is unavailable, or the passkey proof did not succeed.'+(e.status===403?' If this is not your request, close this page.':'');start.disabled=false;}
};
})();`;

function nonce(req: Request) { return readRenamedCookie(req, COOKIE); }
function decode(v: unknown) { if (typeof v !== 'string' || !v.length || v.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(v)) throw new ActConfirmationRefused(); return Buffer.from(v, 'base64url'); }

/** Mount only with both passkey switches on. */
export function mountActConfirmationRoutes(app: Express) {
  if (!actConfirmationEnabled()) return;
  const limiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: false, legacyHeaders: false });
  const limited = rateLimit({ windowMs: 900_000, limit: 30, standardHeaders: false, legacyHeaders: false });
  const body = express.json({ limit: '16kb' });
  app.get(`${PATH}/ceremony.js`, limiter, (_, res) => { res.set(HEADERS).type('application/javascript').send(SCRIPT); });
  app.get(`${PATH}/:id`, limiter, (_, res) => { res.set(HEADERS).type('html').send(SHELL); });
  for (const operation of ['proof/challenge', 'proof', 'complete']) app.post(`${PATH}/:id/${operation}`, limiter, limited, body, async (req, res) => {
    res.set(HEADERS);
    try {
      if (typeof req.headers.origin !== 'string' || !signingCeremonyOrigins().includes(req.headers.origin)) throw new ActConfirmationRefused();
      const id = req.params.id; if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new ActConfirmationRefused();
      const cookieOptions = { httpOnly: true, sameSite: 'strict' as const, path: PATH, secure: req.secure || req.headers.origin.startsWith('https://'), maxAge: 600_000 };
      if (operation === 'proof/challenge') {
        const old = nonce(req), n = old && /^[A-Za-z0-9_-]{20,64}$/.test(old) ? old : randomBytes(32).toString('base64url');
        const out = await openActProof(db, { requestId: id, browserNonceHash: hash(n) }); setRenamedCookie(res, COOKIE, n, cookieOptions); res.json({ ...out, rpId: passkeyRpId() }); return;
      }
      const n = nonce(req); if (!n || !/^[A-Za-z0-9_-]{20,64}$/.test(n)) throw new ActConfirmationRefused();
      const b = req.body; if (!b || typeof b.ceremonyId !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(b.ceremonyId)) throw new ActConfirmationRefused();
      const a = { requestId: id, ceremonyId: b.ceremonyId, browserNonceHash: hash(n), credentialId: decode(b.credentialId),
        assertion: { authenticatorData: decode(b.authenticatorData), clientDataJson: decode(b.clientDataJson), signature: decode(b.signature) } };
      if (operation === 'proof') {
        const result = await proveAct(db, a); const { nonce: newNonce, ...out } = result.outcome === 'confirm' ? result : { ...result, nonce: undefined };
        if (newNonce) setRenamedCookie(res, COOKIE, newNonce, cookieOptions); res.json(out); return;
      }
      res.json(await completeAct(db, a));
    } catch (e) {
      // The uniform refusal (wrong person, another browser's nonce, a consumed request or ceremony). At the completion it has
      // its own code, so the page can say "start again from the link" rather than the door's own FORBIDDEN, which is only
      // ever reached after the requester's passkey verified (#7240). Before the completion it stays FORBIDDEN.
      if (e instanceof ActConfirmationRefused) { res.status(403).json({ code: operation === 'complete' ? 'ACT_CONFIRMATION_REFUSED' : 'FORBIDDEN' }); return; }
      // A door's own typed refusal (expired, stale, cooling-off, the sole-owner block, a role gate): its code only, never its text.
      if (e instanceof GraphQLError && typeof e.extensions.code === 'string' && e.extensions.code !== 'INTERNAL_SERVER_ERROR') {
        // Cooling-off also says when the window ends: it is the requester's own passkey, proved on this page.
        const windowEndsAt = e.extensions.code === 'PASSKEY_COOLING_OFF' && typeof e.extensions.windowEndsAt === 'string' ? e.extensions.windowEndsAt : undefined;
        res.status(403).json(windowEndsAt ? { code: e.extensions.code, windowEndsAt } : { code: e.extensions.code }); return;
      }
      respondInternalFault(res, 'act-confirmation-ceremony', new Error('Act confirmation failed.'));
    }
  });
}
