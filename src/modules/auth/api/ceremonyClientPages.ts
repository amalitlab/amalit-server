/**
 * #1631 PR2 (cor:aut:040:02, 07): the server-hosted passkey pages a person uses, with no portal dependency.
 *
 * - `/passkeys/register`: confirm who you are (GitHub, Google, Apple, or an email link bound to this browser), then add
 *   a first passkey; or vouch with a passkey you already hold and add a later one. The page names the account the
 *   passkey is being added to before the authenticator prompt (Rook, #1631 6316353964, Q2.3).
 * - `/passkeys/window/end`: confirm who you are by a method other than the registration's, then end a first passkey's
 *   cooling-off window early.
 *
 * The script is served from this origin (`/passkeys/assets/ceremony.js`), so the CSP allows no inline script. Forms
 * may post to the identity providers' authorize pages, because the sign-in start answers with a redirect there.
 */
import type { Express, Request, Response } from 'express';
import { db } from '../../../shared/integrations/db/client.js';
import { peekFreshSignIn, type FreshSignInPurpose } from '../lib/passkeys/freshSignIn.js';
import { CEREMONY_BROWSER_COOKIE } from './freshSignInRoutes.js';
import { createHash } from 'node:crypto';
import { ceremonyShell } from './ceremonyShell.js';
import { passkeyRpId } from '../lib/signing/config.js';
import { readRenamedCookie } from '../../../shared/lib/renamedRequestNames.js';
import { getPortalBaseUrl } from '../../../shared/lib/portalUrl.js';
import type { NextPage } from './freshSignInRoutes.js';
import { brandNameHtml, brandNameJs } from '../../../shared/lib/brandName.js';

export const CEREMONY_SCRIPT_PATH = '/passkeys/assets/ceremony.js';

const CLIENT_PAGE_HEADERS = {
  'Cache-Control': 'no-store',
  // Not no-referrer: that makes a browser send Origin: null on the pages' POSTs (see ceremonyPages.ts).
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': [
    "default-src 'none'", "script-src 'self'", "connect-src 'self'", "style-src 'unsafe-inline'",
    "form-action 'self' https://github.com https://accounts.google.com https://appleid.apple.com",
    "frame-ancestors 'none'", "base-uri 'none'",
  ].join('; '),
  'X-Frame-Options': 'DENY',
};

export const signInForms = (next: NextPage, providersOnly = false) => `
<div class="signin">
${(['github', 'google', 'apple'] as const).map((p) => `<form method="post" action="/passkeys/sign-in/${p}/start"><input type="hidden" name="next" value="${next}"><button type="submit">Confirm with ${p === 'github' ? 'GitHub' : p === 'google' ? 'Google' : 'Apple'}</button></form>`).join('\n')}
${providersOnly ? '<p class="hint">An email link can\'t be used to remove a passkey.</p>' : `<form id="email-form"><input type="hidden" name="next" value="${next}"><label>Or email me a link <input type="email" name="email" required maxlength="320" autocomplete="email"></label> <button type="submit">Send link</button></form>
<p class="hint">Open the link in this browser. The link works for 15 minutes.</p>`}
</div>`;

// #3700 R4: the passkey list's rows and status badge. amalit-server#8429: an alert line, and the result area's buttons.
const LIST_CSS = '.alert{border-left:4px solid #b45309;padding-left:.75rem}[role=status]:empty{display:none}' + '#passkey-list ul{list-style:none;margin:0 0 1rem;padding:0}#passkey-list li{padding:.5rem 0;border-bottom:1px solid rgba(127,127,127,.4)}.badge{display:inline-block;padding:0 .5rem;border:1px solid currentColor;border-radius:1rem;font-size:.875rem}details summary{cursor:pointer;min-height:2.75rem}';

export function send(res: Response, title: string, body: string): void {
  res.status(200).set(CLIENT_PAGE_HEADERS).type('html')
    .send(ceremonyShell({ title, extraCss: LIST_CSS, body: `${body}\n<script src="${CEREMONY_SCRIPT_PATH}" defer></script>` }));
}

const METHOD_NAMES: Record<string, string> = { github: 'GitHub', google: 'Google', apple: 'Apple', email: 'an email link' };

/** This browser's live fresh sign-in for `purpose`, if exactly one (spends nothing; hadron-internal#302: another step's is unseen). */
async function liveSignIn(req: Request, purpose: FreshSignInPurpose) {
  const raw = readRenamedCookie(req, CEREMONY_BROWSER_COOKIE);
  return raw ? peekFreshSignIn(db, { browserNonceHash: createHash('sha256').update(raw).digest('hex'), purpose }) : null;
}

/**
 * amalit-server#8429: where the register page returns to, from a FIXED list (never a URL from the request). `account` is
 * the portal's account page (amalit-portal links there); `action` is a page opened in a new tab from an action that
 * needed a passkey, so returning is closing the tab. Anything else is no return target: the page still serves.
 */
type ReturnTarget = 'account' | 'action';
const returnTargetOf = (v: unknown): ReturnTarget | null => (v === 'account' || v === 'action' ? v : null);
const NEXT_FOR_RETURN: Record<ReturnTarget, NextPage> = { account: 'register-account', action: 'register-action' };

/** The Cancel line, and what the page offers after a successful add, for a return target. */
function returnMarkup(target: ReturnTarget | null): { cancel: string; after: string } {
  const portal = getPortalBaseUrl();
  if (target === 'action') {
    return { cancel: '<p class="hint">Changed your mind? Close this tab to go back to what you were doing. Nothing is added.</p>',
      after: 'Next: close this tab and go back to what you were doing.' };
  }
  if (portal) {
    const href = target === 'account' ? `${portal}/app/account` : `${portal}/app`;
    return { cancel: `<p><a href="${href}">Cancel</a></p>`, after: '' };
  }
  return { cancel: '', after: '' };
}

/** Mount the pages; called from the dark ceremony mount only. */
export function mountCeremonyClientPages(app: Express, opts: { windowHours: number }): void {
  app.get('/passkeys/register', async (req, res) => {
    // #1897 B2: a person sent here from an email sign-in with no passkey is led back to it once the passkey is added.
    // amalit-server#8429: otherwise a fixed return target, carried through the email round trip as the leg's `next`.
    const target = req.query.next === 'sign-in' ? null : returnTargetOf(req.query.return);
    const next: NextPage = req.query.next === 'sign-in' ? 'sign-in' : target ? NEXT_FOR_RETURN[target] : 'register';
    const { cancel, after } = returnMarkup(target);
    // Uma P2-1: show step 1 as done while this browser holds a live confirmation. amalit-server#8429: the sign-in choices
    // stay on the page, hidden, so an expiry shows them again in place; the add button is never disabled.
    const live = await liveSignIn(req, 'register').catch(() => null);
    const minutes = live ? Math.max(1, Math.ceil(live.secondsLeft / 60)) : 0;
    const liveLine = live
      // Uma (#8640 UX 2): the confirmation is the status; the countdown is a timer, which is not announced on each change.
      ? `<p class="done" id="confirm-live"><span role="status"><strong>Confirmed with ${METHOD_NAMES[live.method] ?? live.method}</strong>.</span> <span id="minutes-left" data-seconds-left="${live.secondsLeft}" role="timer">${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left</span> to add your passkey.</p>`
      : '';
    send(res, 'Add a passkey', `<main data-page="register" data-next="${next}" data-after="${after}" data-window-hours="${opts.windowHours}" data-rp-id="${passkeyRpId()}">
<h1>Add a passkey</h1>
<p>A passkey lets you approve changes on ${brandNameHtml()} with your fingerprint, face or device PIN. You never need one to sign in.</p>
${cancel}
<h2>Your first passkey</h2>
<section id="confirm-step" tabindex="-1" aria-labelledby="confirm-heading">
<h3 id="confirm-heading">1. Confirm it's you</h3>
${liveLine}
<div id="confirm-choices"${live ? ' hidden' : ''}>
<p id="confirm-expired" class="alert" hidden><strong>Your confirmation has expired. Confirm again to continue.</strong></p>
<p>Confirm who you are in this browser. The confirmation lasts 10 minutes.</p>
${signInForms(next)}
</div>
</section>
<h3>2. Name and add it</h3>
<p><label>Name for this passkey <input id="label" maxlength="64" placeholder="for example, Work laptop"></label></p>
<div><button id="add-first">Add my first passkey</button>
<div id="account-check" hidden>
<p id="account" role="alert" tabindex="-1"></p>
<p><button id="confirm-account">Continue</button> <button id="stop-account">Not my account: stop</button></p>
</div></div>
<div id="status-first" role="status" aria-live="polite" tabindex="-1"></div>
${next === 'sign-in' ? '<p id="continue-signin" hidden><a href="/auth/passkey/sign-in">Continue signing in</a></p>' : ''}
<h2>Add another passkey using one you have</h2>
<p>Use a passkey you already have, on this device or another, to approve the new one. A passkey added in the last ${opts.windowHours} hours can't do this yet.</p>
<div><button id="add-later">Use a passkey I have</button></div>
<div id="status-later" role="status" aria-live="polite" tabindex="-1"></div>
</main>`);
  });

  app.get('/passkeys/window/end', (_req, res) => {
    send(res, 'End the cooling-off window', `<main data-page="window">
<h1>End your first passkey's cooling-off window early</h1>
<p>Confirm who you are with a method you did <strong>not</strong> use to add the passkey. Then anything it signed stops being pending.</p>
${signInForms('window')}
<p><button id="end-window">Continue</button></p>
<p id="window-passkey" role="alert" tabindex="-1" hidden></p>
<p><button id="confirm-window" hidden>Yes, I added this passkey: end the window</button> <button id="not-mine-window" hidden>I didn't add this passkey</button></p>
<p id="status-window" role="status" aria-live="polite"></p>
</main>`);
  });

  // #1631 PR3 (cor:aut:040:08): remove a passkey after proving who you are with ANOTHER passkey or an identity
  // provider (never an email link). Removing it signs out the sessions it signed in (Holger, 2026-10-21, #29507).
  app.get('/passkeys/revoke', async (req, res) => {
    const live = await liveSignIn(req, 'revoke').catch(() => null);
    const viaProvider = live && live.method !== 'email'
      // Uma #2230 P2-1: start spends this one confirmation, so the provider buttons wait hidden for the script to swap in.
      ? `<p class="done" role="status" id="revoke-idp-confirmed"><strong>Confirmed with ${METHOD_NAMES[live.method] ?? live.method}</strong>. <button id="revoke-idp">Show my passkeys</button></p>
<div id="revoke-idp-again" hidden><p class="hint">That confirmation is used up. Confirm again to remove another passkey.</p>${signInForms('revoke', true)}</div>`
      : signInForms('revoke', true);
    send(res, 'Remove a passkey', `<main data-page="revoke" data-rp-id="${passkeyRpId()}">
<h1>Remove a passkey</h1>
<p>Prove it's you, then choose the passkey to remove. Anything it already signed keeps its state, except a first passkey still in its
cooling-off window, whose pending signatures then never count. <strong>Removing a passkey also signs out the sessions it signed in.</strong></p>
<h2>1. Prove it's you</h2>
<p><button id="revoke-passkey">Use another of my passkeys</button></p>
<p>Or confirm with the identity provider linked to your account:</p>
${viaProvider}
<p class="hint">Lost every passkey and have no linked GitHub, Google or Apple account? Contact ${brandNameHtml()} support.</p>
<p id="status-revoke" role="status" aria-live="polite"></p>
<h2>2. Choose the passkey to remove</h2>
<div id="passkey-list" tabindex="-1" aria-live="polite"></div>
</main>`);
  });

  app.get(CEREMONY_SCRIPT_PATH, (_req, res) => {
    res.status(200).set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' })
      .send(CEREMONY_SCRIPT.split(BRAND_TOKEN).join(brandNameJs()));
  });
}

/** The page script: WebAuthn calls and same-origin JSON requests; nothing else. */
/** amalit-server#8950: where the script carries the brand name; swapped for its JavaScript-string form when served. */
const BRAND_TOKEN = '@@BRAND@@';

const CEREMONY_SCRIPT = String.raw`'use strict';
(function () {
  var $ = function (id) { return document.getElementById(id); };
  // amalit-server#8640 UX 1: a message that asks for an action carries the button that does it.
  var say = function (id, msg, action) {
    var s = $(id); if (!s) return;
    s.textContent = action ? msg + ' ' : msg;
    if (action) {
      var b = document.createElement('button'); b.type = 'button'; b.textContent = action.label;
      b.onclick = function () { s.textContent = ''; action.run(); };
      s.appendChild(b);
    }
  };
  // Back to step 1, in place: the confirmation a failed attempt used is spent, so the choices to confirm again are shown.
  var restartRevoke = function () { idpSpent(); var b = $('revoke-passkey'); if (b) b.focus(); };
  var restartWindow = function () { var b = document.querySelector('main form button'); if (b) b.focus(); };
  var enc = function (buf) {
    var s = ''; var b = new Uint8Array(buf);
    for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  var dec = function (s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
    var bin = atob(s); var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  var TOO_MANY = 'Too many attempts. Wait a minute and try again.';
  // amalit-server#9067: a provider sign-in that is not strong gets one fixed text from the server; show it as it is.
  var notStrongOr = function (r, fallback) {
    return r.json().catch(function () { return {}; }).then(function (b) {
      throw new Error(b && b.code === 'SIGN_IN_NOT_STRONG' && typeof b.message === 'string' ? b.message : fallback);
    });
  };
  var post = function (path, body) {
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { if (r.status === 429) throw new Error(TOO_MANY); return r; });
  };
  var main = document.querySelector('main');
  var emailForm = $('email-form');
  if (emailForm) emailForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = new FormData(emailForm);
    // Andi P3: the status line of THIS page, for the result and for an error alike.
    var out = main.dataset.page === 'window' ? 'status-window' : 'status-first';
    post('/passkeys/sign-in/email', { email: f.get('email'), next: f.get('next') }).then(function (r) {
      // Dorian P3: a refused or failed request is not a sent link.
      if (!r.ok) throw new Error(r.status === 400 ? 'Enter a valid email address.' : 'That didn\'t work. Try again.');
      say(out, 'If that address belongs to an account, a link is on its way. Open it in this browser.');
    }).catch(function (e) { say(out, e && e.message ? e.message : 'That didn\'t work. Try again.'); });
  });

  var challenge = function () {
    return post('/passkeys/register/challenge').then(function (r) { if (!r.ok) throw new Error('refused'); return r.json(); });
  };
  // Uma P2-2: the account check takes focus, and offers a way out that clears the ceremony.
  var confirmAccount = function (handle, opener) {
    return new Promise(function (resolve, reject) {
      var box = $('account-check'); var a = $('account');
      // #3700 R3: the check sits directly under the button that opened it.
      if (opener && opener.parentNode && opener.nextSibling !== box) opener.parentNode.insertBefore(box, opener.nextSibling);
      a.textContent = 'You are adding a passkey to the @@BRAND@@ account @' + handle + '. Continue only if that is your account.';
      box.hidden = false; a.focus();
      $('confirm-account').onclick = function () { box.hidden = true; resolve(); };
      $('stop-account').onclick = function () {
        box.hidden = true;
        // Dorian P3: stop always ends with a visible result, even when the request fails; nothing was added either way.
        post('/passkeys/register/stop').then(function (r) {
          reject(new Error(r.ok ? 'Stopped. Nothing was added, and this page forgot the confirmation.'
            : 'Stopped. Nothing was added. Close this page to make sure the confirmation is forgotten.'));
        }, function (e) {
          reject(new Error(e && e.message === TOO_MANY ? TOO_MANY + ' Nothing was added.' : 'Stopped. Nothing was added. Close this page to make sure the confirmation is forgotten.'));
        });
      };
    });
  };
  // amalit-server#8429: a status line can carry the button that does what it asks, in the same place.
  var show = function (id, msg, action) {
    var s = $(id); if (!s) return;
    s.textContent = '';
    if (msg) s.appendChild(document.createElement('p')).textContent = msg;
    if (action) {
      var b = document.createElement('button'); b.type = 'button'; b.textContent = action.label;
      b.onclick = function () { s.textContent = ''; action.run(); };
      s.appendChild(b);
      // #8640 QA 1: a result that asks for something takes focus, so its button is the next stop.
      if (s.focus) s.focus();
    }
  };
  // amalit-server#8429: the confirmation is spent, expired or missing: show the sign-in choices again, in place.
  var showConfirmAgain = function (expired) {
    if ($('confirm-live')) $('confirm-live').hidden = true;
    if ($('confirm-choices')) $('confirm-choices').hidden = false;
    if ($('confirm-expired')) $('confirm-expired').hidden = !expired;
    if ($('confirm-step')) $('confirm-step').focus();
  };
  // "N minutes left" while the confirmation is live; at zero the choices come back with the expired heading.
  var left = $('minutes-left');
  if (left) {
    var ends = Date.now() + 1000 * Number(left.dataset.secondsLeft || 0);
    var tick = function () {
      var s = Math.round((ends - Date.now()) / 1000);
      if (s <= 0) { stopCountdown(); if (!registering) showConfirmAgain(true); return; }
      var m = Math.max(1, Math.ceil(s / 60));
      left.textContent = m + (m === 1 ? ' minute' : ' minutes') + ' left';
    };
    var timer = setInterval(tick, 15000);
    // A tab back from sleep shows the right minutes at once, not at the next tick (#8640 LOCAL F5).
    if (document.addEventListener) document.addEventListener('visibilitychange', function () { if (timer) tick(); });
  }
  // The confirmation is spent once register/start binds it: nothing counts down to an expiry after that (#8640 F1).
  // #8654 N1: the last "N minutes left" must not stay on screen; "Confirmed with X. Ready to add your passkey." is true.
  // #8654 F3: at zero the timer is cleared too, so a tab coming back does not re-run tick and move focus again.
  var stopCountdown = function () { if (timer) { clearInterval(timer); timer = null; } if (left) left.textContent = 'Ready'; };
  var confirmedHere = function () { return !!(left && $('confirm-live') && !$('confirm-live').hidden); };
  var NOT_CREATED = 'Your passkey wasn\'t created. The prompt may have been closed or timed out, or this device may not be able to keep a passkey. You can try again, or use another device or browser, or a passkey manager.';
  // One open ceremony (#3700 BLIND P2: one account check serves both openers). amalit-server#8429: a failed or
  // cancelled creation keeps it, so "Try again" re-prompts inside the same ceremony (its 5 minutes), spending nothing new.
  var registering = false;
  var open = null; // { ceremonyId, publicKey, vouch, until }
  var finished = function (vouch, done) {
    var out = vouch ? 'status-later' : 'status-first';
    var first = done.kind === 'first';
    var after = main.dataset.next === 'sign-in' && first ? 'Next: continue signing in.' : (main.dataset.after || 'Next: nothing more to do here; you can close this page.');
    show(out, (first
      ? 'Passkey added. For the next ' + main.dataset.windowHours + ' hours, anything it signs stays pending and it can\'t approve a grant; we emailed you a link to remove it if this wasn\'t you. '
      : 'Passkey added. We emailed you a notice. ') + after);
    show(vouch ? 'status-first' : 'status-later', '');
    if (first && main.dataset.next === 'sign-in' && $('continue-signin')) $('continue-signin').hidden = false;
    if (first && $('confirm-live')) $('confirm-live').hidden = true;
    if (first) stopCountdown();
  };
  var createAndFinish = function () {
    var c = open; var out = c.vouch ? 'status-later' : 'status-first';
    show(out, 'Follow the prompt on your device to create the passkey.');
    return navigator.credentials.create({ publicKey: c.publicKey }).then(function (cred) {
      show(out, 'Saving your passkey...');
      var response = {
        id: cred.id, rawId: enc(cred.rawId), type: cred.type,
        response: {
          clientDataJSON: enc(cred.response.clientDataJSON), attestationObject: enc(cred.response.attestationObject),
          transports: cred.response.getTransports ? cred.response.getTransports() : []
        },
        clientExtensionResults: cred.getClientExtensionResults()
      };
      var label = (($('label') || {}).value || '').trim() || 'Passkey';
      // Once finish is sent the ceremony may be consumed, whatever comes back: no retry inside it (#8640 LOCAL F2).
      c.finishSent = true;
      return post('/passkeys/register/finish', { ceremonyId: c.ceremonyId, response: response, label: label }).then(function (r) {
        if (!r.ok) { var e = new Error('finish'); e.finish = true; throw e; }
        return r.json();
      });
    }).then(function (done) { open = null; registering = false; finished(c.vouch, done); }, function (e) {
      registering = false;
      if (e && e.message === TOO_MANY) return show(out, TOO_MANY);
      // #8654 N2: once finish was sent, a lost or failed reply does not say whether the passkey was saved. Say so, and
      // point at the list; nothing is re-sent. A non-vouched page shows its sign-in choices again, as before.
      if (c.finishSent) {
        open = null;
        // The choices come back first, so the message and its button keep focus (#8798 BLIND P3 a, UX N3).
        if (!c.vouch) showConfirmAgain(true);
        show(out, 'We couldn\'t confirm your passkey was saved. It may not have been, or it may already be added. Check your passkeys before adding another. You\'ll be asked to confirm it\'s you again.',
          { label: 'Open my passkey list', run: function () { window.location.assign('/passkeys/revoke'); } });
        return;
      }
      var stillOpen = Date.now() < c.until;
      if (stillOpen) return show(out, NOT_CREATED, { label: 'Try again', run: function () { registering = true; createAndFinish(); } });
      open = null;
      if (!c.vouch) { show(out, ''); return showConfirmAgain(true); }
      show(out, 'That took too long, so nothing was added.', { label: 'Start again', run: function () { register(true); } });
    });
  };
  var register = function (vouch) {
    var out = vouch ? 'status-later' : 'status-first';
    // #4621 item 4: an ignored click says why, on the clicked opener's own line, and leaves the pending check alone.
    if (registering) { show(out, 'Finish or stop the passkey you are adding first.'); return; }
    // amalit-server#8429: with no confirmation here, the click leads to step 1 instead of failing.
    if (!vouch && !confirmedHere()) {
      show(out, 'Confirm it\'s you first (step 1), then add your passkey.');
      return showConfirmAgain(!!left);
    }
    // A capability hint, never the only gate: the button is still offered and the attempt still made.
    if (!window.PublicKeyCredential) show(out, 'This browser may not support passkeys. If nothing happens, try another browser or device.');
    registering = true;
    show(vouch ? 'status-first' : 'status-later', '');
    show(out, 'Getting ready...');
    var ceremonyId;
    challenge().then(function (c) {
      ceremonyId = c.ceremonyId;
      if (!vouch) return post('/passkeys/register/start', { ceremonyId: ceremonyId });
      show(out, 'Use the passkey you have to approve the new one.');
      return navigator.credentials.get({ publicKey: { challenge: dec(c.challenge), rpId: main.dataset.rpId, userVerification: 'required', allowCredentials: [] } })
        .then(function (a) {
          return post('/passkeys/register/start', { ceremonyId: ceremonyId, vouch: {
            credentialId: enc(a.rawId), authenticatorData: enc(a.response.authenticatorData),
            clientDataJson: enc(a.response.clientDataJSON), signature: enc(a.response.signature) } });
        });
    }).then(function (r) {
      if (r.ok) return r.json();
      return r.json().catch(function () { return {}; }).then(function (b) {
        var e = new Error('refused'); e.code = b && b.error; throw e;
      });
    }).then(function (options) {
      // A decoded copy: the server's answer is left as it came.
      var src = options.publicKey;
      var pk = Object.assign({}, src, {
        challenge: dec(src.challenge),
        user: Object.assign({}, src.user, { id: dec(src.user.id) }),
        excludeCredentials: (src.excludeCredentials || []).map(function (x) { return { type: x.type, id: dec(x.id) }; })
      });
      if (!vouch) stopCountdown();
      open = { ceremonyId: ceremonyId, publicKey: pk, vouch: vouch, until: Date.now() + 270000 };
      show(out, ''); // the account check is the visible step now
      return confirmAccount(options.account.handle, $(vouch ? 'add-later' : 'add-first')).then(createAndFinish);
    }).catch(function (e) {
      registering = false; open = null;
      show(vouch ? 'status-first' : 'status-later', ''); // an ignored click's message does not outlive the attempt
      if (e && e.message === TOO_MANY) return show(out, TOO_MANY);
      if (e && e.name === 'NotAllowedError' && vouch) return show(out, 'Nothing was added: the passkey prompt was closed or timed out.', { label: 'Try again', run: function () { register(true); } });
      if (vouch) return show(out, e && e.message && e.message !== 'refused' ? e.message : 'That passkey can\'t approve a new one: it may have been removed, or it was added in the last ' + main.dataset.windowHours + ' hours.', { label: 'Try another passkey', run: function () { register(true); } });
      if (e && e.code === 'has-passkey') {
        return show(out, 'This account already has a passkey, so the new one must be approved by a passkey you have.', { label: 'Use a passkey I have', run: function () { register(true); } });
      }
      if (e && e.message && e.message !== 'refused') return show(out, e.message);
      show(out, ''); // the expired heading above says it, in place (#8640 QA 3)
      showConfirmAgain(true);
    });
  };
  // #1631 PR3: the revocation page.
  var revokeCeremony = null;
  var fmtDate = function (v) {
    return new Date(v).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  };
  var el = function (tag, text, cls) { var e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
  // #4621 item 3: a date is a <time datetime> holding the ISO instant; the text stays the local, minute-precision form.
  // BLIND P2 (George): a missing or malformed timestamp renders as plain text, never a RangeError that aborts the list.
  var timeEl = function (v) {
    // Only a string is a timestamp here (the API sends ISO strings): anything else never reaches Date, so a malformed
    // JSON value can neither throw at coercion nor pass as an epoch date (BLIND P2, delta).
    var d = typeof v === 'string' ? new Date(v) : null;
    if (!d || isNaN(d.getTime())) return document.createTextNode('an unknown date');
    var t = el('time', fmtDate(v)); t.setAttribute('datetime', d.toISOString()); return t;
  };
  // Append text and dates to an element: each part is a string or a date marked { date: v }.
  var appendTextAndDates = function (e, parts) {
    parts.forEach(function (x) { e.appendChild(typeof x === 'string' ? document.createTextNode(x) : timeEl(x.date)); });
    return e;
  };
  var line = function (tag, parts, cls) { return appendTextAndDates(el(tag, '', cls), parts); };
  var row = function (p) {
    var li = el('li');
    var removed = !!p.revokedAt;
    var head = el('div');
    head.appendChild(el('strong', p.label));
    head.appendChild(document.createTextNode(' '));
    head.appendChild(el('span', removed ? 'Removed' : p.prover ? 'In use' : 'Active', 'badge'));
    li.appendChild(head);
    li.appendChild(line('div', ['Added ', { date: p.registeredAt }, p.inWindow && !removed ? ' (in its cooling-off window)' : '']));
    // #4621 item 1: every removed row says when, whether or not it came with an email-link record.
    if (removed) li.appendChild(line('div', ['Removed ', { date: p.revokedAt }]));
    if (p.cancel) {
      var d = el('details'); d.appendChild(el('summary', 'Details'));
      d.appendChild(line('p', ['Removed by its email link at ', { date: p.cancel.at }, ' from ' + (p.cancel.ip || 'an unknown address') + ' (' + (p.cancel.userAgent || 'unknown browser') + ')']));
      li.appendChild(d);
    }
    if (p.prover && !removed) {
      li.appendChild(el('div', 'Used to prove it is you. Use another passkey or a provider to remove it.', 'hint'));
    } else if (!removed) {
      var b = el('button', 'Remove');
      b.setAttribute('aria-label', 'Remove the passkey ' + p.label);
      b.onclick = function () {
        if (!window.confirm('Remove the passkey "' + p.label + '"? This also signs out the sessions it signed in.')) return;
        post('/passkeys/revoke/finish', { ceremonyId: revokeCeremony, credentialId: p.credentialId }).then(function (r) {
          say('status-revoke', r.ok ? 'Removed "' + p.label + '". Next: start again from step 1 to remove another passkey, or close this page.' : 'Not removed. Prove it\'s you again to try once more.',
            r.ok ? null : { label: 'Prove it\'s you again', run: restartRevoke });
          if (r.ok) { $('passkey-list').textContent = ''; revokeCeremony = null; }
        }).catch(function (e) { say('status-revoke', e.message); });
      };
      li.appendChild(b);
    }
    return li;
  };
  var renderList = function (passkeys) {
    var box = $('passkey-list'); box.textContent = '';
    var removable = passkeys.filter(function (p) { return !p.revokedAt && !p.prover; });
    var removedOrProver = passkeys.filter(function (p) { return p.revokedAt || p.prover; });
    var group = function (items) { var ul = el('ul'); items.forEach(function (p) { ul.appendChild(row(p)); }); return ul; };
    // #4621 item 2: say so when nothing here can be removed.
    if (removable.length) box.appendChild(group(removable)); else box.appendChild(el('p', passkeys.length ? 'No passkey here can be removed.' : 'You have no passkeys to remove.', 'hint'));
    if (removedOrProver.length) { box.appendChild(el('h3', 'Removed, or used to prove it is you')); box.appendChild(group(removedOrProver)); }
  };
  // The identity-provider confirmation is spent (or was refused) at start: offer the providers again (Uma #2230 P2-1).
  var idpSpent = function () {
    if (!$('revoke-idp-confirmed') || !$('revoke-idp-again')) return;
    $('revoke-idp-confirmed').hidden = true;
    $('revoke-idp-again').hidden = false;
  };
  var revokeStart = function (viaPasskey) {
    say('status-revoke', '');
    post('/passkeys/revoke/challenge').then(function (r) { if (!r.ok) throw new Error('refused'); return r.json(); }).then(function (c) {
      revokeCeremony = c.ceremonyId;
      if (!viaPasskey) return post('/passkeys/revoke/start', { ceremonyId: c.ceremonyId });
      return navigator.credentials.get({ publicKey: { challenge: dec(c.challenge), rpId: main.dataset.rpId, userVerification: 'required', allowCredentials: [] } })
        .then(function (a) {
          return post('/passkeys/revoke/start', { ceremonyId: c.ceremonyId,
            credentialId: enc(a.rawId), authenticatorData: enc(a.response.authenticatorData),
            clientDataJson: enc(a.response.clientDataJSON), signature: enc(a.response.signature) });
        });
    }).then(function (r) {
      if (!viaPasskey) idpSpent();
      if (!r.ok) return notStrongOr(r, viaPasskey ? 'That passkey can\'t prove it: it may be removed.' : 'Confirm with your identity provider first, in this browser, within the last 10 minutes.');
      return r.json();
    }).then(function (b) { renderList(b.passkeys); $('passkey-list').focus && $('passkey-list').focus(); })
      .catch(function (e) {
        if (e && e.name === 'NotAllowedError') return say('status-revoke', 'Cancelled. Nothing was removed.');
        say('status-revoke', e && e.message && e.message !== 'refused' ? e.message : 'That didn\'t work, so nothing was removed.', { label: 'Prove it\'s you again', run: restartRevoke });
      });
  };
  if ($('revoke-passkey')) $('revoke-passkey').addEventListener('click', function () { revokeStart(true); });
  if ($('revoke-idp')) $('revoke-idp').addEventListener('click', function () { revokeStart(false); });
  if ($('add-first')) $('add-first').addEventListener('click', function () { register(false); });
  if ($('add-later')) $('add-later').addEventListener('click', function () { register(true); });
  if ($('end-window')) $('end-window').addEventListener('click', function () {
    say('status-window', '');
    post('/passkeys/window/preview').then(function (r) {
      if (!r.ok) return notStrongOr(r, 'Confirm who you are first, with a different method than you used to add the passkey, within the last 10 minutes. If you have, no passkey of yours is in its cooling-off window.');
      return r.json();
    }).then(function (p) {
      var w = $('window-passkey'); var b = $('confirm-window');
      var how = { github: 'GitHub', google: 'Google', apple: 'Apple', email: 'an email link' }[p.method] || 'another method';
      w.textContent = '';
      appendTextAndDates(w, [ 'The passkey "' + p.label + '" was added on ', { date: p.registeredAt }, ' after confirming with ' + how + '. Ending its cooling-off window makes anything it signed count as signed by you, so continue only if you added it.' ]);
      var n = $('not-mine-window');
      w.hidden = false; b.hidden = false; n.hidden = false; w.focus();
      // Uma P2-4: the case this preview exists to catch.
      n.onclick = function () {
        b.hidden = true; n.hidden = true;
        say('status-window', 'Nothing was changed. Remove that passkey now: use the "Remove this passkey" link in the email we sent when it was added (no sign-in needed), or sign in and remove it from the passkeys in your account. Contact @@BRAND@@ support if you need help.',
          { label: 'Remove a passkey', run: function () { window.location.assign('/passkeys/revoke'); } });
      };
      b.onclick = function () {
        b.hidden = true; $('not-mine-window').hidden = true;
        post('/passkeys/window/end').then(function (r) {
          if (!r.ok) return notStrongOr(r, 'Not ended. Confirm who you are again, then press Continue.').catch(function (e) { say('status-window', e.message, { label: 'Confirm again', run: restartWindow }); });
          say('status-window', 'The cooling-off window has ended. Anything the passkey signed is no longer pending. Next: nothing more to do here; you can close this page.');
        }).catch(function (e) { say('status-window', e.message); });
      };
    }).catch(function (e) { say('status-window', e.message); });
  });
})();
`;
