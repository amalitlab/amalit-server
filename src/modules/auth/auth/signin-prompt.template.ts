/**
 * #168 — server-hosted sign-in prompt for an MCP connector flow.
 *
 * Rendered by `GET /oauth/authorize` when the caller has no session, did not
 * choose a `login_provider`, and `resource` is exactly this server's `/mcp`.
 * The inline branch in `oauth.ts` requires `q.login_provider === undefined`
 * and q.resource === `${origin}/mcp` with a trusted, non-null origin.
 * An omitted provider defaults (#7191) to the first configured one of GitHub, Google, Apple, else email
 * (`defaultLoginProvider`). The page explains why a sign-in is needed and its main button (`{{signInLabel}}`,
 * `{{signInUrl}}`) starts that default flow and returns to the same authorize URL, then (#2844) one equal link per
 * OTHER provider the deployment has fully configured (`{{providerLinks}}`, empty when there is none), plus
 * `{{emailFallback}}`: a secondary link to the same authorize URL with `login_provider=email` (the existing
 * email-entry page), or nothing when the main button already is email. A plain link, not a form: the target is a
 * GET that changes no state, so there is nothing for CSRF to protect.
 *
 * All placeholders are HTML-escaped by `renderTemplate`; `clientName` is
 * attacker-controlled (DCR). `signInUrl` is built by the caller from the
 * allow-listed provider and `encodeURIComponent(req.originalUrl)` only (or is `emailUrl` when the default is email);
 * `emailUrl` is the fixed local `/oauth/authorize` path plus the original query.
 */

import { HADRON_HEADER_STYLE } from './hadron-header.template.js';

import { SHARED_STYLE } from './email-entry.template.js';

export const SIGNIN_PROMPT_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Sign in to {{brandName}}</title>
${SHARED_STYLE}
${HADRON_HEADER_STYLE}
</head>
<body>
  <main>
    {{brandHeader}}
    <h1>Sign in to {{brandName}}</h1>
    <p><strong>{{clientName}}</strong> is asking to connect to your {{brandName}} account.</p>
    <p class="muted">Returns to: <code>{{redirectAnchor}}</code></p>
    <p>You need to sign in to {{brandName}} first. After you sign in, you&#39;ll come back to review and approve the connection.</p>
    <a class="button" href="{{signInUrl}}">Continue with {{signInLabel}}</a>
    {{providerLinks}}
    {{emailFallback}}
    <p class="muted">If you didn&#39;t expect this, close this tab.</p>
  </main>
</body>
</html>
`;

/**
 * #7191 — the `{{emailFallback}}` fragment when the main button is a provider; spliced in before `renderTemplate`, so
 * its own placeholders are escaped like the page's.
 */
export const SIGNIN_PROMPT_EMAIL_FALLBACK = `<p class="muted">No {{signInLabel}} account? <a href="{{emailUrl}}">Use email instead</a></p>`;
