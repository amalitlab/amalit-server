/**
 * hadron-server#6896 (slice 32 of #6864; decision D7): the composition reaches `core`'s jobs, its two HTTP mounts and
 * the slots it fills below it only through `core` itself: the jobs and mounts through its manifest
 * (`src/modules/core/module.ts`, read from the list in `modules.ts`), the fills through `core`'s own `fill.ts`, which
 * `hooks.ts` imports because it is the first import of every stand-alone script.
 *
 * #7499: its MCP tools too, the ones moved into core so far.
 *
 * It reads every non-test source file under `src/composition` (not `test/`: the test setup fills two of `core`'s slots
 * lazily, so a test's `vi.mock` applies, and is slice 33, #6897) and lists the names it imports from `core` that are
 * now `core`'s to start, mount or fill. A new tie fails here: add the job, mount or fill to `core` and read it from there.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPOSITION = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(COMPOSITION, '../..');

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

/** Each relative import or re-export of a file: its target, from the repository root, and the names it binds. */
function imports(file: string): Array<{ target: string; names: string[] }> {
  const text = readFileSync(file, 'utf8');
  const out: Array<{ target: string; names: string[] }> = [];
  for (const m of text.matchAll(/(?:import|export)\s+(?:type\s+)?([^'";]*?)\s*from\s*['"](\.[^'"]+)['"]/g)) {
    const names = [...m[1].matchAll(/([A-Za-z_$][\w$]*)(?:\s+as\s+[\w$]+)?/g)].map((n) => n[1]).filter((n) => n !== 'type');
    out.push({ target: relative(REPO, resolve(dirname(file), m[2])), names });
  }
  for (const m of text.matchAll(/import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    out.push({ target: relative(REPO, resolve(dirname(file), m[1])), names: ['<dynamic>'] });
  }
  return out;
}

describe('#6896 the composition reaches core\'s jobs, mounts and fills only through core', () => {
  const all = sourceFiles(COMPOSITION).map((file) => ({ file: relative(REPO, file), imports: imports(file) }));

  it('imports none of the names core starts, mounts or fills itself', () => {
    const hits = all.flatMap(({ file, imports: list }) =>
      list.filter((i) => i.target.startsWith('src/modules/core/'))
        .flatMap((i) => i.names.filter((n) => CORES_OWN.has(n)).map((n) => `${file}: ${n} from ${i.target}`)));
    expect(hits).toEqual([]);
  });

  it('imports core\'s manifest only in the list of modules, and core\'s fill only in hooks.ts', () => {
    const by = (target: string) => all.filter((f) => f.imports.some((i) => i.target === target)).map((f) => f.file).sort();
    expect(by('src/modules/core/module.js')).toEqual(['src/composition/modules.ts']);
    expect(by('src/modules/core/fill.js')).toEqual(['src/composition/hooks.ts']);
  });

  // LOCAL F1 on #7501: deleting a mount call failed no test. Every mount core's manifest names is called by server.ts.
  it('server.ts calls every mount core\'s manifest names', async () => {
    const { moduleManifests } = await import('../modules.js');
    const server = readFileSync(join(COMPOSITION, 'server.ts'), 'utf8');
    const names = Object.keys(moduleManifests.core.routes);
    expect(names.sort()).toEqual(['publicAssets', 'signingCeremony']);
    for (const name of names) expect(server, name).toMatch(new RegExp(`moduleManifests\\.core\\.routes\\.${name}\\(app\\)`));
  });

  // #7499: the MCP tools too. A group nobody calls is a missing tool; the tool-surface golden sees only the tools that a
  // deployment lists, and signing is off in most.
  it('reaches core\'s MCP tool files only through the manifest, and server.ts calls every group once', async () => {
    const { moduleManifests } = await import('../modules.js');
    const toolFiles = readdirSync(join(REPO, 'src/modules/core/mcp')).filter((f) => /Tools\.ts$/.test(f)).map((f) => `src/modules/core/mcp/${f.replace(/ts$/, 'js')}`);
    expect(toolFiles.length).toBeGreaterThanOrEqual(10);
    expect(all.flatMap(({ file: from, imports: list }) => list.filter((i) => toolFiles.includes(i.target)).map((i) => `${from}: ${i.target}`))).toEqual([]);

    const server = readFileSync(join(COMPOSITION, 'mcp/server.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(server).toContain('const coreTools = moduleManifests.core.mcpTools;');
    const called = [...server.matchAll(/\bcoreTools\.(\w+)\(coreMcpHost\);/g)].map((m) => m[1]);
    expect([...called].sort()).toEqual(Object.keys(moduleManifests.core.mcpTools).sort());
    // Every module that states MCP tools is called: a third one needs its own line in server.ts.
    expect(Object.values(moduleManifests).filter((m) => 'mcpTools' in m).map((m) => m.name)).toEqual(['core', 'specs']);
    expect(server).toContain('moduleManifests.specs.mcpTools(');
  });
});
