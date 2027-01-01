/**
 * #6160 (p03f1): where a checkout keeps the OAuth page templates, for the #3451 header layout proof
 * (oauth-header-layout.ts). The proof renders a baseline checkout and the current one, which can sit on either side of
 * the folder move (#6156), so each checkout is resolved on its own.
 *
 * The choice is by file existence, never by a failed import: a template that throws while it evaluates must surface its
 * own error, not fall back silently to another layout. Pinned by scripts/oauthHeaderLayout6160.test.ts.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The layouts, newest first: after the folder move, then before it. Relative to the checkout root. */
export const TEMPLATE_DIRS = ['src/modules/auth/auth', 'src/auth'] as const;
/** The templates the proof renders, in the order it reads them. */
export const TEMPLATE_NAMES = ['signin-prompt', 'email-entry', 'consent', 'login-error'] as const;

/** The checkout's template directory: the first layout that holds every template. Throws when none does. */
export function templateDir(root: string): string {
  for (const rel of TEMPLATE_DIRS) {
    const dir = resolve(root, rel);
    if (TEMPLATE_NAMES.every((n) => existsSync(resolve(dir, `${n}.template.ts`)))) return dir;
  }
  throw new Error(`no OAuth templates in ${root}: looked in ${TEMPLATE_DIRS.join(' and ')}`);
}

/** The checkout's template modules, in TEMPLATE_NAMES order. */
export function loadTemplates(root: string): Promise<Record<string, unknown>[]> {
  const dir = templateDir(root);
  return Promise.all(TEMPLATE_NAMES.map((n) => import(pathToFileURL(resolve(dir, `${n}.template.ts`)).href)));
}
