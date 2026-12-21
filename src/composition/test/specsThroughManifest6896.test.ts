/**
 * amalit-server#6896 (slice 32 of #6864; decisions D7 and D10): the composition reaches the `specs` module only through
 * its manifest. D10 makes `specs` the pilot from above; exit condition 2 says the composition reaches a piloted module
 * only through its manifest, so the one composition file that names `specs` is the list of modules.
 *
 * It reads every non-test source file under `src/composition` and lists those that import from `src/modules/specs/`.
 * A new tie fails here: put it in the manifest (`src/modules/specs/module.ts`) and read it from there.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPOSITION = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(COMPOSITION, '../..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__golden__' ? [] : sourceFiles(path);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}

/** Every module specifier a file imports or re-exports, static or dynamic. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) out.push(m[1]);
  return out;
}

describe('#6896 the composition reaches specs only through its manifest', () => {
  it('names src/modules/specs in one file, the list of modules, and imports only the manifest there', () => {
    const importers = new Map<string, string[]>();
    for (const file of sourceFiles(COMPOSITION)) {
      const hits = specifiers(readFileSync(file, 'utf8'))
        .filter((s) => s.startsWith('.'))
        .map((s) => relative(REPO, resolve(dirname(file), s)))
        .filter((target) => target.startsWith('src/modules/specs/'));
      if (hits.length) importers.set(relative(REPO, file), hits);
    }
    expect(Object.fromEntries(importers)).toEqual({ 'src/composition/modules.ts': ['src/modules/specs/module.js'] });
  });
});
