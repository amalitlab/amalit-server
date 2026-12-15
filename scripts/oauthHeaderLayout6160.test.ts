/**
 * #6160 (p03f1): the OAuth header layout proof (scripts/e2e/oauth-header-layout.ts) loads the templates of each
 * checkout from that checkout's own layout. Before the fix it read `src/modules/auth/auth/` for both, so a baseline
 * checkout from before the folder move (templates under `src/auth/`) aborted before rendering.
 *
 * The resolution lives in scripts/e2e/oauthTemplates.ts so it can be driven here without Playwright
 * (scripts/e2e/ is outside the vitest run). Each checkout is a throwaway tree with stand-in templates.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTemplates, templateDir, TEMPLATE_NAMES, TEMPLATE_DIRS } from './e2e/oauthTemplates';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'oauth6160-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** A checkout whose templates sit in `rel`, each exporting one marker constant per template the proof reads. */
function checkout(name: string, rel: string, body = (n: string) => `export const MARK = ${JSON.stringify(`${name}:${n}`)};\n`) {
  const dir = join(root, name, rel);
  mkdirSync(dir, { recursive: true });
  for (const n of TEMPLATE_NAMES) writeFileSync(join(dir, `${n}.template.ts`), body(n));
  return join(root, name);
}

describe('#6160 oauth layout: each checkout resolves its own template directory', () => {
  it('the two layouts are the post-move one first, then the pre-move one', () => {
    expect(TEMPLATE_DIRS).toEqual(['src/modules/auth/auth', 'src/auth']);
  });

  it('a comparison across the move loads the baseline from src/auth and the current tree from src/modules/auth/auth', async () => {
    const before = checkout('before', 'src/auth');
    const after = checkout('after', 'src/modules/auth/auth');
    expect(templateDir(before)).toBe(join(before, 'src/auth'));
    expect(templateDir(after)).toBe(join(after, 'src/modules/auth/auth'));
    const [b, a] = await Promise.all([loadTemplates(before), loadTemplates(after)]);
    expect(b.map((m: { MARK: string }) => m.MARK)).toEqual(TEMPLATE_NAMES.map((n) => `before:${n}`));
    expect(a.map((m: { MARK: string }) => m.MARK)).toEqual(TEMPLATE_NAMES.map((n) => `after:${n}`));
  });

  it('this repository resolves to the post-move layout', () => {
    expect(templateDir(join(__dirname, '..'))).toBe(join(__dirname, '..', 'src/modules/auth/auth'));
  });

  it('a checkout with neither layout is refused, naming both places it looked', () => {
    mkdirSync(join(root, 'empty'));
    expect(() => templateDir(join(root, 'empty'))).toThrow(/no OAuth templates.*src\/modules\/auth\/auth.*src\/auth/);
  });

  it('a template that fails to evaluate surfaces its own error; the fallback is by file existence, not by a failed import', async () => {
    const broken = checkout('broken', 'src/modules/auth/auth', () => 'throw new Error("template exploded");\n');
    checkout('broken', 'src/auth'); // a pre-move copy that would load if a failed import fell back to it
    await expect(loadTemplates(broken)).rejects.toThrow('template exploded');
  });
});
