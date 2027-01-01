/**
 * amalit-server#9623 (acceptance 7, the gate's condition 3) — the structure of the suspension check. A person's credential
 * is resolved in more than one place, so this test lists, by pattern, every source file that verifies a sign-in token,
 * looks up an API key, an App key or a worker session's credential by its hash, or redeems an OAuth code, and fails when a
 * new one appears that neither holds the check (`isSuspendedHere(`) nor is on the explicit list of files that resolve
 * nothing that is let in, with the reason. A second list does the same for the callers of the shared resolver: each
 * answers the refusal (`respondAccountSuspended(` or the GraphQL mapping of `AccountSuspended`) or forwards it to the
 * fault tail, which answers it. The issue's list of places is a snapshot; this test is what counts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = resolve(SRC, '..');

/** A file that resolves a person's credential, with the least number of checks it must hold. */
const GATED: Record<string, number> = {
  // resolveJwt, the impersonating admin, resolveUserApiKey, the worker session credential's holder, a person-owned App's owner
  'src/modules/auth/middleware/auth.ts': 5,
  'src/modules/auth/api/sessionRoutes.ts': 1, // GET /auth/me
  'src/modules/auth/auth/oauth.ts': 2, // the consent page's cookie (GET and POST), the code redemption at POST /oauth/token
  'src/modules/platform/integrations/mailboxConnect.ts': 3, // the start (bearer JWT), and the callback that completes it (before the exchange and in its transaction)
};

/** Files that match a pattern and let nobody in on their own, with the reason. */
const NOT_A_RESOLVER: Record<string, string> = {
  'src/modules/auth/auth/jwt.ts': 'defines verifyJwt: the signature and expiry only; every caller goes through verifyAuthenticatedJwt',
  'src/modules/auth/auth/signIn.ts': 'defines verifyAuthenticatedJwt: a primitive; each caller judges the account it names',
  'src/modules/auth/auth/index.ts': 're-exports verifyAuthenticatedJwt',
  'src/modules/auth/auth/authRate.ts': 'reads the sign-in only to key a rate limit; it lets nothing in, and the route it guards is checked itself',
  'src/modules/platform/lib/workerSessionCredential.ts': "defines checkWorkerSessionCredential; it reports the holder's flag and auth's token step judges it",
};

/** What resolves a person's credential: a token verified, a key or credential looked up by its hash, an OAuth code redeemed. */
const RESOLVES = [
  /(?<!function\s)\bverify(?:Authenticated)?Jwt\s*\(/,
  /export\s*\{[^}]*\bverifyAuthenticatedJwt\b/,
  /export\s+async\s+function\s+verify(?:Authenticated)?Jwt\b/,
  /\b(?:userApiKey|appKey|workerSessionCredential)\s*\.\s*find(?:Unique|First)(?:OrThrow)?\s*\(\s*\{\s*where:\s*\{\s*keyHash\b/,
  /(?<!function\s)\bcheckWorkerSessionCredential\s*\(/,
  /\bauthCode\s*\.\s*findUnique\s*\(\s*\{\s*where:\s*\{\s*codeHash\b/,
];
const CHECK = /(?<!function\s)\bisSuspendedHere\s*\(/g;

/** Every caller of the shared resolver, and how a refusal it throws is answered. */
const ANSWERS = /(?<!function\s)\brespondAccountSuspended\s*\(|\binstanceof AccountSuspended\b/;
const FORWARDS_TO_FAULT_TAIL: Record<string, string> = {
  'src/modules/core/api/graphViewRoute.ts': 'next(error): the fault tail answers 403 ACCOUNT_SUSPENDED',
  'src/modules/platform/lib/requestSessionBinding.ts': 'passes the throw to its caller (tests and the composition)',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'generated' || e.name === 'test' ? [] : sourceFiles(path);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}
const files = sourceFiles(SRC).map((file) => ({ path: relative(REPO, file), text: readFileSync(file, 'utf8') }));
const resolvers = files.filter(({ text }) => RESOLVES.some((re) => re.test(text)));
const callers = files.filter(({ path, text }) => /(?<!function\s)\bresolveCredentialContextWithStatus\s*\(/.test(text) && path !== 'src/modules/auth/middleware/auth.ts');

describe('#9623: every place that resolves a person\'s credential checks the suspension', () => {
  it('is checked, or on the list of files that let nobody in', () => {
    const unknown = resolvers.map((r) => r.path).filter((p) => !(p in GATED) && !(p in NOT_A_RESOLVER));
    expect(unknown, 'a new file resolves a person\'s credential: check it with isSuspendedHere, or list it in NOT_A_RESOLVER with its reason').toEqual([]);
  });

  it.each(Object.entries(GATED))('%s holds at least %i check(s)', (path, least) => {
    const file = resolvers.find((r) => r.path === path);
    expect(file, `${path} no longer resolves a credential: remove it from GATED`).toBeDefined();
    expect([...file!.text.matchAll(CHECK)].length).toBeGreaterThanOrEqual(least);
  });

  it('no file is on both lists, and every listed file still matches', () => {
    for (const path of Object.keys(NOT_A_RESOLVER)) {
      expect(path in GATED).toBe(false);
      expect(resolvers.some((r) => r.path === path), `${path} is listed but no longer matches`).toBe(true);
    }
  });
});

describe('#9623: every caller of the shared resolver answers its refusal', () => {
  it('answers ACCOUNT_SUSPENDED itself, or forwards it to the fault tail', () => {
    expect(callers.length).toBeGreaterThan(0);
    const silent = callers.filter(({ path, text }) => !ANSWERS.test(text) && !(path in FORWARDS_TO_FAULT_TAIL)).map((c) => c.path);
    expect(silent, 'a new caller of resolveCredentialContextWithStatus: answer AccountSuspended (respondAccountSuspended) or forward it with next()').toEqual([]);
  });

  it('the fault tail answers it', () => {
    const tail = files.find((f) => f.path === 'src/composition/frame/faultTail.ts')!;
    expect(tail.text).toMatch(/\brespondAccountSuspended\s*\(res, err\)/);
  });

  it('every file said to forward still calls the resolver', () => {
    for (const path of Object.keys(FORWARDS_TO_FAULT_TAIL)) expect(callers.some((c) => c.path === path), path).toBe(true);
  });
});
