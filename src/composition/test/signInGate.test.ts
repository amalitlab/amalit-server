/**
 * amalit-server#8929 (S9, item 6) — the structure of the sign-in gate. There is no single choke point where a session is issued to a
 * person, so this test lists every source file that calls `signJwt(` or `issueLoginCode(` and fails when a new one appears that is
 * neither gated (it calls `assertMayStartSignIn(`) nor on the explicit list of files that are not a sign-in by a person. The list of
 * places in the issue is a snapshot; this test is what counts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = resolve(SRC, '..');

/**
 * A file that completes a new sign-in by a person, with the least number of gate calls it must hold. A call is `assertMayStartSignIn(` or the
 * file's own `answerIfSuspended(` (which wraps it and answers the refusal), counted once for each use and once for the wrapper's own call.
 */
const GATED: Record<string, number> = {
  'src/modules/auth/api/providerSignInRoutes.ts': 4, // GitHub, Google, Apple: each issues a cookie (Option-C) or a handoff code after one user resolution; 3 uses + the wrapper
  'src/modules/auth/api/emailSignInRoutes.ts': 3, // the demo door (POST /auth/email/code) and the magic link's verify (Option-C and the portal handoff); 2 uses + the wrapper
  'src/modules/auth/api/passkeySignInRoutes.ts': 1, // after the assertion is proven, inside its transaction
  'src/modules/auth/api/sessionRoutes.ts': 1, // POST /auth/session: the redemption of a handoff code
  'src/modules/auth/auth/devLogin.ts': 1,
  'src/modules/auth/auth/oauth.ts': 1, // the App Review demo code (POST /oauth/authorize/email/code)
};

/** Files that call or define the two, and are not a sign-in by a person. */
const NOT_A_SIGN_IN: Record<string, string> = {
  'src/modules/auth/auth/jwt.ts': 'defines signJwt',
  'src/modules/auth/auth/authHandoff.ts': 'defines issueLoginCode',
  'src/modules/auth/api/graphql/schema/resolvers.impersonation.ts': 'an admin impersonating a person is not a sign-in by that person (and `imp` tokens are refused at /auth/me)',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'generated' || e.name === 'test' ? [] : sourceFiles(path);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}

const CALL = /(?<!function\s)(?<![.\w])(signJwt|issueLoginCode)\s*\(/g;
const GATE = /(?<!function\s)\b(?:assertMayStartSignIn|answerIfSuspended)\s*\(/g;
const count = (re: RegExp, text: string) => [...text.matchAll(re)].length;

const callers = sourceFiles(SRC)
  .map((file) => ({ path: relative(REPO, file), text: readFileSync(file, 'utf8') }))
  .filter(({ text }) => count(CALL, text) > 0 || /export\s+(async\s+)?function\s+(signJwt|issueLoginCode)\b/.test(text));

describe('every place that issues a session to a person', () => {
  it('is gated, or on the list of what is not a sign-in', () => {
    const unknown = callers.map((c) => c.path).filter((p) => !(p in GATED) && !(p in NOT_A_SIGN_IN));
    expect(unknown, 'a new file calls signJwt( or issueLoginCode(: gate it with assertMayStartSignIn, or list it as not a sign-in with its reason').toEqual([]);
  });

  it.each(Object.entries(GATED))('%s holds at least %i gate call(s)', (path, least) => {
    const file = callers.find((c) => c.path === path);
    expect(file, `${path} no longer calls signJwt( or issueLoginCode(: remove it from GATED`).toBeDefined();
    expect(count(GATE, file!.text)).toBeGreaterThanOrEqual(least);
  });

  it('no file is on both lists, and every listed file still exists', () => {
    for (const path of Object.keys(NOT_A_SIGN_IN)) {
      expect(path in GATED).toBe(false);
      expect(callers.some((c) => c.path === path), `${path} is listed but no longer calls or defines them`).toBe(true);
    }
  });
});
