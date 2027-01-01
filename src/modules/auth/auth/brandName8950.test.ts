/**
 * amalit-server#8950 (slice d of #7110, QAIG = a): the OAuth pages and the account mails say the deployment's brand
 * name. The brand is read once at boot, so each case sets the variable, resets the module registry and loads the
 * modules afresh.
 *
 * The census is the checklist (PR body). The pin is a sweep: with another name set, no page and no mail carries
 * `Hadron` or `Amalit`; with the default every page names `Amalit` and none names `Hadron`; a name with markup in it
 * is inert in every page and every mail body. The one named exception is the grant sentence the platform's act
 * template writes (cor:acl:140:02); it is a database row, not a page of this module, and has its own pin in
 * `src/modules/platform/api/brandName8950.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const HOSTILE = `Acme <b>&"'</b>`;
const HOSTILE_HTML = 'Acme &lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;';

async function load(name: string | undefined) {
  vi.resetModules();
  vi.stubEnv('AMALIT_BRAND_NAME', name ?? '');
  vi.stubEnv('HADRON_BRAND_NAME', '');
  const oauth = await import('./oauth.js');
  const email = await import('./email.js');
  const loginError = await import('./login-error.template.js');
  const t = {
    ...(await import('./consent.template.js')),
    ...(await import('./code-page.template.js')),
    ...(await import('./signin-prompt.template.js')),
    ...(await import('./switch-account.template.js')),
    ...(await import('./email-entry.template.js')),
  };
  const params = { clientName: 'Some App', email: 'a@b.test', signInLabel: 'GitHub', signInUrl: '/x', code: 'abc' };
  const pages: Record<string, string> = {
    consent: oauth.renderConsent({
      oauthScopes: ['mcp'], clientName: 'Some App', redirectUri: 'https://app.example/cb', resource: 'https://r.example',
      clientId: 'c', codeChallenge: 'x', codeChallengeMethod: 'S256', state: 's', csrfToken: 't', grantProof: 'p',
      account: { handle: 'ana', email: 'ana@example.test' },
    } as never),
    consentAccountScope: oauth.renderConsent({
      oauthScopes: ['account'], clientName: 'Some App', redirectUri: 'http://127.0.0.1:9/cb', resource: 'https://r.example',
      clientId: 'c', codeChallenge: 'x', codeChallengeMethod: 'S256', state: 's', csrfToken: 't', grantProof: 'p',
      account: { handle: 'ana', email: 'ana@example.test' },
    } as never),
    consentCodePage: oauth.renderConsent({
      oauthScopes: ['mcp'], clientName: 'Some App', redirectUri: 'https://app.example/cb', resource: 'https://r.example',
      clientId: 'c', codeChallenge: 'x', codeChallengeMethod: 'S256', state: 's', csrfToken: 't', grantProof: 'p',
      codeDelivery: 'page', account: { handle: 'ana', email: 'ana@example.test' },
    } as never),
    codePage: oauth.renderTemplate(t.CODE_PAGE_TEMPLATE, { ...t.CODE_PAGE_WORDS_CODE, code: 'abc', nonce: 'n', clientName: 'Some App', warning: 'w' }),
    signInPrompt: oauth.renderTemplate(t.SIGNIN_PROMPT_TEMPLATE, params),
    switchChoice: oauth.renderTemplate(t.SWITCH_CHOICE_TEMPLATE.replace('{{choiceLinks}}', ''), params),
    startAgain: oauth.renderTemplate(t.START_AGAIN_TEMPLATE.replace('{{startAgain}}', ''), params),
    emailEntry: oauth.renderTemplate(t.EMAIL_ENTRY_TEMPLATE, params),
    emailSent: oauth.renderTemplate(t.EMAIL_SENT_TEMPLATE, params),
    reviewCode: oauth.renderTemplate(t.REVIEW_CODE_TEMPLATE, params),
    loginError: loginError.renderLoginErrorPage(),
  };
  const when = new Date('2026-12-27T10:00:00Z');
  const mails: Record<string, { subject: string; html: string }> = {
    deletion: email.accountDeletionNoticeContent(),
    signInLink: email.signInLinkContent('https://s.example/auth/email/verify?token=t'),
    ceremonyLink: email.ceremonySignInLinkContent('https://s.example/c?token=t'),
    passkeyFirst: email.passkeyNoticeEmail({ kind: 'first', label: 'Laptop', registeredAt: when, cancelUrl: 'https://s.example/passkeys/cancel?token=t', windowEndsAt: when }),
    passkeyLater: email.passkeyNoticeEmail({ kind: 'later', label: 'Phone', registeredAt: when }),
  };
  return { pages, mails };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('with another brand name set', () => {
  it('no page and no mail carries Hadron or Amalit, and every one carries the name', async () => {
    const { pages, mails } = await load('Acme Memory');
    for (const [key, html] of Object.entries(pages)) {
      expect(html, `page ${key}`).not.toMatch(/Hadron|Amalit(?!\s+CLI)/);
      expect(html, `page ${key}`).toContain('Acme Memory');
    }
    for (const [key, m] of Object.entries(mails)) {
      expect(`${m.subject}\n${m.html}`, `mail ${key}`).not.toMatch(/Hadron|Amalit/);
    }
    for (const key of ['deletion', 'signInLink', 'passkeyFirst', 'passkeyLater']) {
      expect(`${mails[key]!.subject}\n${mails[key]!.html}`, `mail ${key}`).toContain('Acme Memory');
    }
    expect(mails.ceremonyLink!.html).toContain('Acme Memory');
  });

  it('the pages show the name as text, not the Amalit logo or caption', async () => {
    const { pages } = await load('Acme Memory');
    expect(pages.signInPrompt).not.toContain('data:image/png');
    expect(pages.signInPrompt).toContain('<span>Acme Memory</span>');
  });

  it('a name with markup in it is inert in every page and every mail body (subjects are plain text)', async () => {
    const { pages, mails } = await load(HOSTILE);
    for (const [key, html] of Object.entries(pages)) {
      expect(html, `page ${key}`).toContain(HOSTILE_HTML);
      expect(html, `page ${key}`).not.toContain('<b>&');
    }
    for (const key of ['deletion', 'signInLink', 'passkeyFirst', 'passkeyLater']) {
      expect(mails[key]!.html, `mail ${key}`).toContain(HOSTILE_HTML);
      expect(mails[key]!.html, `mail ${key}`).not.toContain('<b>');
      expect(mails[key]!.subject, `mail ${key}`).toContain(HOSTILE);
    }
    expect(mails.ceremonyLink!.html).toContain(HOSTILE_HTML);
  });

  it('a name that looks like a placeholder is not substituted a second time', async () => {
    const { pages } = await load('{{clientName}}');
    expect(pages.signInPrompt).toContain('{{clientName}}');
    expect(pages.signInPrompt).toContain('Some App');
  });
});

describe('with the default or an empty value', () => {
  it.each([[undefined], ['   ']])('every page and mail names Amalit and none names Hadron (value %j)', async (value) => {
    const { pages, mails } = await load(value);
    for (const [key, html] of Object.entries(pages)) {
      expect(html, `page ${key}`).toContain('Amalit');
      expect(html, `page ${key}`).not.toContain('Hadron');
    }
    for (const [key, m] of Object.entries(mails)) {
      expect(`${m.subject}\n${m.html}`, `mail ${key}`).toContain('Amalit');
      expect(`${m.subject}\n${m.html}`, `mail ${key}`).not.toContain('Hadron');
    }
  });

  it('keeps the Amalit logo header exactly', async () => {
    const { pages } = await load(undefined);
    const { HADRON_HEADER } = await import('./hadron-header.template.js');
    expect(pages.signInPrompt).toContain(HADRON_HEADER);
  });

  it('keeps the subjects as they were', async () => {
    const { mails } = await load(undefined);
    expect(mails.deletion!.subject).toBe('Your Amalit account was deleted');
    expect(mails.signInLink!.subject).toBe('Sign in to Amalit');
    expect(mails.passkeyFirst!.subject).toBe('A passkey was added to your Amalit account');
  });
});
