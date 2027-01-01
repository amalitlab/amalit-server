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
import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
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

  // #6899 PR 4: the memory-only server (`memoryOnly/`) is a second composition of `auth` and `core` alone. It names its two
  // manifests in `memoryOnly/server.ts` (it may not import `modules.ts`, which loads every module) and fills `core`'s slots
  // through `core`'s own fill in `memoryOnly/fill.ts`, its `hooks.ts`.
  it('imports core\'s manifest only in the lists of modules, and core\'s fill only in the two fills of the registers', () => {
    const by = (target: string) => all.filter((f) => f.imports.some((i) => i.target === target)).map((f) => f.file).sort();
    expect(by('src/modules/core/module')).toEqual(['src/composition/memoryOnly/server.ts', 'src/composition/modules.ts']);
    expect(by('src/modules/core/fill')).toEqual(['src/composition/hooks.ts', 'src/composition/memoryOnly/fill.ts']);
  });

  it('the memory-only server calls every mount core\'s manifest names', async () => {
    const { coreModule } = await import('../../modules/core/module.js');
    const server = readFileSync(join(COMPOSITION, 'memoryOnly/server.ts'), 'utf8');
    for (const name of Object.keys(coreModule.routes)) expect(server, name).toMatch(new RegExp(`coreModule\\.routes\\.${name}\\(app\\)`));
    expect(server.match(/startModuleJobs\('core', coreModule\.jobs\)/g)).toHaveLength(1);
  });

  // LOCAL F1 on #7501: deleting a mount call failed no test. Every mount core's manifest names is called by server.ts.
  it('server.ts calls every mount core\'s manifest names', async () => {
    const { moduleManifests } = await import('../modules.js');
    const server = readFileSync(join(COMPOSITION, 'server.ts'), 'utf8');
    const names = Object.keys(moduleManifests.core.routes);
    expect(names.sort()).toEqual(['graphView', 'publicAssets', 'signingCeremony']);
    for (const name of names) expect(server, name).toMatch(new RegExp(`moduleManifests\\.core\\.routes\\.${name}\\(app\\)`));
  });

  // #7499: the MCP tools too. A group nobody calls is a missing tool; the tool-surface golden sees only the tools that a
  // deployment lists, and signing is off in most.
  it('reaches core\'s MCP tool files only through the manifest, and server.ts calls every group once', async () => {
    const { moduleManifests } = await import('../modules.js');
    const toolFiles = readdirSync(join(REPO, 'src/modules/core/mcp')).filter((f) => /Tools\.ts$/.test(f)).map((f) => `src/modules/core/mcp/${f.replace(/ts$/, 'js')}`);
    expect(toolFiles.length).toBeGreaterThanOrEqual(10);
    expect(all.flatMap(({ file: from, imports: list }) => list.filter((i) => toolFiles.includes(i.target)).map((i) => `${from}: ${i.target}`))).toEqual([]);

    // Read as syntax, not as text: a call in a comment or a string is not a call, and a regular expression over the source cannot tell.
    const source = ts.createSourceFile('server.ts', readFileSync(join(COMPOSITION, 'mcp/server.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
    const dotted = (node: ts.Node): string => (ts.isPropertyAccessExpression(node) ? `${dotted(node.expression)}.${node.name.text}` : ts.isIdentifier(node) ? node.text : '?');
    const aliases: string[] = [];
    const called: string[] = [];
    let specsCalls = 0;
    const walk = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'coreTools' && node.initializer) aliases.push(dotted(node.initializer));
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && dotted(node.expression.expression) === 'coreTools' && node.arguments.length === 1 && dotted(node.arguments[0]!) === 'coreMcpHost') {
        called.push(node.expression.name.text);
      }
      if (ts.isCallExpression(node) && dotted(node.expression) === 'moduleManifests.specs.mcpTools') specsCalls++;
      ts.forEachChild(node, walk);
    };
    walk(source);
    expect(aliases).toEqual(['moduleManifests.core.mcpTools']);
    expect([...called].sort()).toEqual(Object.keys(moduleManifests.core.mcpTools).sort());
    // Every module that states MCP tools is called: a third one needs its own line in server.ts.
    expect(Object.values(moduleManifests).filter((m) => 'mcpTools' in m).map((m) => m.name)).toEqual(['core', 'specs']);
    expect(specsCalls).toBe(1);
  });
  // #7755: the surface golden is exported with signing off, so it never saw this group. A call that is deleted from server.ts,
  // or a manifest that stops carrying `signing`, would drop three tools only where the switch is on.
  it('registers core\'s signing group through the manifest when signing is on, and nothing when it is off', async () => {
    const { createTestableMcpServer } = await import('../mcp/server.js');
    const TOOLS = ['amalit_request_signature', 'amalit_get_signing_request', 'amalit_withdraw_signing_request'];
    try {
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
      const on = createTestableMcpServer({ workerCredential: null, userId: 'u', roles: [], clientId: 'user:u' }).toolNames();
      for (const name of TOOLS) expect(on, name).toContain(name);
      vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
      const off = createTestableMcpServer({ workerCredential: null, userId: 'u', roles: [], clientId: 'user:u' }).toolNames();
      for (const name of TOOLS) expect(off, name).not.toContain(name);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
