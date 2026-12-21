/**
 * hadron-server#6772 — the pages of the consent screen's "Switch account" control.
 *
 * - `SWITCH_CHOICE_TEMPLATE`: the answer to `POST /oauth/authorize/switch`, after the browser's `amalit_token` is
 *   cleared. It offers every configured provider and email, even when the request named a provider or is for `/mcp`,
 *   so the person can choose another account (a straight bounce to GitHub would come back as the same account,
 *   hadron-portal#1218). `{{choiceLinks}}` is a pre-rendered fragment of `<a class="button">` links whose hrefs the
 *   caller escapes; every other placeholder is escaped by `renderTemplate`.
 * - `START_AGAIN_TEMPLATE`: the 403 answer to a consent or switch form that is out of date (its CSRF token no longer
 *   matches the browser's account). `{{startAgain}}` is either the one link to the authorize URL, rebuilt only from
 *   re-validated values, or (when they do not validate) a line telling the reader to start again from the application,
 *   so the page is never a dead end.
 *
 * Wording and styling are tunable, as the consent screen's are (hrn:node:hadronmemory.com:specs:cor:aut:030:01).
 */

import { HADRON_HEADER, HADRON_HEADER_STYLE } from './hadron-header.template.js';
import { SHARED_STYLE } from './email-entry.template.js';

/** The style the two pages add to `SHARED_STYLE`: the choice links stack, one per line. */
const CHOICE_STYLE = `  <style>
    .choices { display: flex; flex-direction: column; gap: 0.75rem; margin-top: 1.5rem; }
    .choices a.button { margin-top: 0; text-align: center; }
  </style>`;

export const SWITCH_CHOICE_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Choose an account</title>
${SHARED_STYLE}
${CHOICE_STYLE}
${HADRON_HEADER_STYLE}
</head>
<body>
  <main>
    ${HADRON_HEADER}
    <h1>Choose an account</h1>
    <p>You are signed out of Amalit in this browser.</p>
    <p><strong>{{clientName}}</strong> is asking to connect to your Amalit account.</p>
    <p class="muted">Returns to: <code>{{redirectAnchor}}</code></p>
    <p>Sign in with the account you want to connect. You will see the approval page again before anything is shared.</p>
    <div class="choices" id="switch-choices">
    {{choiceLinks}}
    </div>
    <p class="muted">If you stop here, nothing is approved and the application&#39;s sign-in will time out.</p>
  </main>
</body>
</html>
`;

export const START_AGAIN_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>This page is out of date</title>
${SHARED_STYLE}
${HADRON_HEADER_STYLE}
</head>
<body>
  <main>
    ${HADRON_HEADER}
    <h1>This page is out of date</h1>
    <p>The account signed in to this browser changed after the page was shown, or the page expired. Nothing was approved.</p>
    {{startAgain}}
  </main>
</body>
</html>
`;

/** The `{{startAgain}}` fragment: one link, whose href the caller builds from re-validated values only. */
export const START_AGAIN_LINK = `<a class="button" id="start-again" href="{{startAgainUrl}}">Start again</a>`;

/** The `{{startAgain}}` fragment when the form's values do not validate: no link, but still a next step. */
export const START_AGAIN_FROM_APP = `<p id="start-again-from-app">Go back to the application and start the sign-in again from there.</p>`;
