/**
 * `normalizeStoredUrnForLookup` (urn.ts) reads a stored row's urn without charging the request's URN-text budget (#8801).
 * It is for emission only: text a caller sent is read through the counted `normalizeUrnForLookup`. So no source file but
 * the one that defines it and the emitter may name it. A new caller fails here; move the call into urnEmit.ts, or read
 * through the counted reader.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;

/** Every source file under `dir` that is not a test, skipping generated code. */
function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'generated' || entry.name === 'node_modules' ? [] : sources(path);
    return SOURCE.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

describe('the uncounted stored-urn reader stays with the emitter', () => {
  it('is named by its definition and urnEmit.ts, and by no other source file', () => {
    // By name, so a named import, a namespace access and a re-export are all caught.
    const naming = ['src', 'scripts', 'prisma']
      .flatMap(sources)
      .filter((file) => readFileSync(join(ROOT, file), 'utf8').includes('normalizeStoredUrnForLookup'))
      .map((file) => relative(ROOT, join(ROOT, file)).split(sep).join('/'))
      .sort();
    // The two expected files are also the proof that the walk reads real sources.
    expect(naming).toEqual(['src/shared/lib/urn.ts', 'src/shared/lib/urnEmit.ts']);
  });
});
