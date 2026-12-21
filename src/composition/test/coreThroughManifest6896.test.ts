/**
 * hadron-server#6896 (slice 32 of #6864; decision D7): the composition reaches `core`'s jobs, its two HTTP mounts and
 * the slots it fills below it only through `core` itself: the jobs and mounts through its manifest
 * (`src/modules/core/module.ts`, read from the list in `modules.ts`), the fills through `core`'s own `fill.ts`, which
 * `hooks.ts` imports because it is the first import of every stand-alone script.
 *
 * It reads every non-test source file under `src/composition` (not `test/`: the test setup fills two of `core`'s slots
 * lazily, so a test's `vi.mock` applies, and is slice 33, #6897) and lists the names it imports from `core` that are
 * now `core`'s to start, mount or fill. A new tie fails here: add the job, mount or fill to `core` and read it from there.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { importsOf, reaches, REPO } from './moduleImports.js';

const COMPOSITION = join(REPO, 'src/composition');

/** The names `core` now starts, mounts or fills itself. */
const CORES_OWN = new Set([
  'startAnonymousMemoryCleanupLoop', 'startAssetJanitorLoop', 'startAssetScanSweepLoop', 'startOrphanObjectReaperLoop',
  'checkPgvectorAtBoot', 'startAssetBytesSweepLoop', 'startPendingEdgePromotionSweepLoop', 'startSessionKeySweepLoop',
  'assertEmbeddingObligationsReconciled', 'startEmbeddingWorkerLoop', 'startEmbeddingBusListener',
  'mountSigningCeremonyRoutes', 'mountPublicAssetRoutes',
  'organizationsOnceNamed', 'assertPersonMemoriesMayBeErased', 'authoredNodeFields',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__golden__' || e.name === 'test' ? [] : sourceFiles(path);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}

describe('#6896 the composition reaches core\'s jobs, mounts and fills only through core', () => {
  const all = sourceFiles(COMPOSITION).map((file) => ({ file: relative(REPO, file), imports: importsOf(file) }));

  it('imports none of the names core starts, mounts or fills itself', () => {
    const hits = all.flatMap(({ file, imports: list }) =>
      list.filter((i) => reaches(i, 'src/modules/core/'))
        .flatMap((i) => i.names.filter((n) => n === '*' || CORES_OWN.has(n)).map((n) => `${file}: ${n} from ${i.target}`)));
    expect(hits).toEqual([]);
  });

  it('imports core\'s manifest only in the list of modules, and core\'s fill only in hooks.ts', () => {
    const by = (target: string) => all.filter((f) => f.imports.some((i) => i.target === target)).map((f) => f.file).sort();
    expect(by('src/modules/core/module')).toEqual(['src/composition/modules.ts']);
    expect(by('src/modules/core/fill')).toEqual(['src/composition/hooks.ts']);
  });

  // LOCAL F1 on #7501: deleting a mount call failed no test. Every mount core's manifest names is called by server.ts.
  it('server.ts calls every mount core\'s manifest names', async () => {
    const { moduleManifests } = await import('../modules.js');
    const server = readFileSync(join(COMPOSITION, 'server.ts'), 'utf8');
    const names = Object.keys(moduleManifests.core.routes);
    expect(names.sort()).toEqual(['publicAssets', 'signingCeremony']);
    for (const name of names) expect(server, name).toMatch(new RegExp(`moduleManifests\\.core\\.routes\\.${name}\\(app\\)`));
  });
});
