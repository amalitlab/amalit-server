/**
 * hadron-server#6896 (slice 32 of #6864; decisions D7 and D10): the composition reaches the `specs` module only through
 * its manifest. D10 makes `specs` the pilot from above; exit condition 2 says the composition reaches a piloted module
 * only through its manifest, so the one composition file that names `specs` is the list of modules.
 *
 * It reads every non-test source file under `src/composition` and lists those that import from `src/modules/specs/`.
 * A new tie fails here: put it in the manifest (`src/modules/specs/module.ts`) and read it from there.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { importsOf, reaches, REPO } from './moduleImports.js';

const COMPOSITION = join(REPO, 'src/composition');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__golden__' ? [] : sourceFiles(path);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}

describe('#6896 the composition reaches specs only through its manifest', () => {
  it('names src/modules/specs in one file, the list of modules, and imports only the manifest there', () => {
    const importers = new Map<string, string[]>();
    for (const file of sourceFiles(COMPOSITION)) {
      const hits = importsOf(file).filter((i) => reaches(i, 'src/modules/specs/')).map((i) => i.target);
      if (hits.length) importers.set(relative(REPO, file), hits);
    }
    expect(Object.fromEntries(importers)).toEqual({ 'src/composition/modules.ts': ['src/modules/specs/module'] });
  });
});
