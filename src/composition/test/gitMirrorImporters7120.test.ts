/**
 * #7120 (follow-up of slice 29, #6893): who may import the Git mirror's two entry files, pinned by name.
 *
 * Slice 29 removed the tests' `vi.mock` of `tools/gh/integrations/github/writeNodeToGit.js` and
 * `syncGraphFromGithub.js`. Two things keep a test away from the real mirror since then:
 * - the mirror's subscriber is registered outside tests only (`gitMirrorNotSubscribedInTests6892.test.ts`);
 * - no module may import `tools/gh` (`ALLOWED` in `scripts/modules/report-boundaries.mjs`), so `pnpm modules:check`
 *   fails a new importer in `core`, `platform`, `proj`, `team` or any other module.
 * Neither stops a NEW direct call from inside `tools/gh` or from `src/composition`, the two places that may import the
 * mirror. This file does: the non-test files that import the two files are exactly the ones listed below. A new
 * importer fails here, and the failure says what to check before the list grows.
 *
 * What counts as an importer. Every `.ts`, `.mts`, `.js` and `.mjs` file under `src/` (but `src/generated/`) and
 * `scripts/` whose name does not end in `.test.<ext>`; test helpers count, because a test reaches what they import.
 * Each file's static `import … from`, side-effect `import '…'`, `export … from` and dynamic `import('…')` with a
 * relative literal path, with or without its extension. A statement that imports types only (`import type …`, `export type … from`) is left out:
 * TypeScript erases it, so it loads nothing. A file that RE-EXPORTS from one of the two is a door to it: the files
 * that import the door are importers too, and so on (`tools/gh/integrations/github/github.ts` is such a door today,
 * with no importer).
 *
 * Not covered: a path built at run time (`import(someVariable)`), and a call through a function another file hands
 * over (a slot, a hook, a callback): those load nothing new here. The second test below is the control of the
 * scanner itself: each form above is found in a sample text, and the type-only forms are not.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SCANNED_DIRS = ['src', 'scripts'];
const MIRROR = 'src/tools/gh/integrations/github';

/** The two entry files and, for each, the non-test files allowed to import it (directly or through a door). */
const ALLOWED_IMPORTERS: Record<string, string[]> = {
  [`${MIRROR}/writeNodeToGit.ts`]: [
    // The only caller of `writeNodeToGit`: the handler of the node-written event, registered outside tests only.
    'src/tools/gh/integrations/github/nodeWrittenSubscriber.ts',
    // These two use `writeNodeFile` and `removeNodeFile` only.
    'src/tools/gh/integrations/github/mirrorNodeMove.ts',
    'src/tools/gh/jobs/sweepGitMirrorObligations.ts',
    // Uses `preflightNodeFile` only: filesystem path checks, no database and no `git`.
    'src/tools/gh/integrations/github/pushMemoryToGit.ts',
  ],
  [`${MIRROR}/syncGraphFromGithub.ts`]: [
    'src/composition/controller/controller.ts',
    'src/composition/mcp/syncGraphTool.ts',
    'src/composition/server.ts',
    'src/tools/gh/api/graphql/schema/resolvers.mutation.gitMirror.ts',
    'src/tools/gh/controller/startup.ts',
    // A one-line barrel (`export { syncGraphFromGithub } from …`): a door, and nobody imports it.
    'src/tools/gh/integrations/github/github.ts',
  ],
};

type ImportKind = 'import' | 'side-effect' | 'export-from' | 'dynamic';
interface ImportRef { kind: ImportKind; specifier: string }

/**
 * The relative module specifiers `text` loads at run time, with how each is loaded. Type-only statements are left
 * out. Read from the TypeScript syntax tree, so a comment inside a statement hides nothing (#7437), and an import
 * written in a comment or a string is not one.
 */
function importsOf(text: string): ImportRef[] {
  const refs: ImportRef[] = [];
  const add = (kind: ImportKind, specifier: ts.Node | undefined): void => {
    if (specifier && ts.isStringLiteralLike(specifier)) refs.push({ kind, specifier: specifier.text });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause) add('side-effect', node.moduleSpecifier);
      else if (!node.importClause.isTypeOnly) add('import', node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) add('export-from', node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add('dynamic', node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('scanned.ts', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return refs.filter((r) => r.specifier.startsWith('.'));
}

/** Every scanned non-test source file, repository-relative. */
function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (path !== 'src/generated' && entry.name !== 'node_modules') found.push(...sourceFiles(path));
      continue;
    }
    if (!/\.(m?ts|m?js)$/.test(entry.name) || /\.test\.(m?ts|m?js)$/.test(entry.name)) continue;
    found.push(path);
  }
  return found;
}

/**
 * The repository-relative source files a relative specifier of `from` may name: `./x.js` is `./x.ts` on disk, and
 * Bundler resolution also takes `./x` for `x.ts` or `x/index.ts` (#7437). The disk is not asked which one exists:
 * a candidate too many errs on the side of a failure.
 */
function resolveSpecifier(from: string, specifier: string): string[] {
  const path = relative(ROOT, resolve(ROOT, dirname(from), specifier)).replace(/\.js$/, '.ts').replace(/\.mjs$/, '.mts');
  return [path, `${path}.ts`, `${path}/index.ts`];
}

/** For one target, every file that imports it, directly or through a file that re-exports from it. */
function importersOf(target: string, graph: Map<string, ImportRef[]>): string[] {
  const importers = new Set<string>();
  const targets = [target];
  const seen = new Set(targets);
  while (targets.length > 0) {
    const current = targets.pop()!;
    for (const [file, refs] of graph) {
      for (const ref of refs) {
        // A `.mts`/`.mjs` script may name a `.ts` source by its `.js` or `.mjs` spelling; compare both.
        const names = resolveSpecifier(file, ref.specifier).some((c) => c === current || c.replace(/\.mts$/, '.ts') === current);
        if (!names) continue;
        importers.add(file);
        if (ref.kind === 'export-from' && !seen.has(file)) {
          seen.add(file);
          targets.push(file);
        }
      }
    }
  }
  return [...importers].sort();
}

describe('#7120: the Git mirror\'s entry files have the importers this file names', () => {
  const graph = new Map<string, ImportRef[]>();
  for (const dir of SCANNED_DIRS) {
    for (const file of sourceFiles(dir)) graph.set(file, importsOf(readFileSync(join(ROOT, file), 'utf8')));
  }

  for (const [target, allowed] of Object.entries(ALLOWED_IMPORTERS)) {
    it(`${target.slice(MIRROR.length + 1)} is imported by these files and no other`, () => {
      // The scan reached the tree: the file itself was read, so an empty list is not a scan that found nothing.
      expect(graph.has(target), `${target} was not scanned`).toBe(true);
      const found = importersOf(target, graph);
      const added = found.filter((f) => !allowed.includes(f));
      const gone = allowed.filter((f) => !found.includes(f));
      expect(
        added,
        `New importer(s) of ${target}: ${added.join(', ')}. Since #6893 no test mocks the Git mirror, so a test that ` +
          'reaches the new call runs the real mirror: database reads, and `git` for a memory that names a repository. ' +
          'Check which tests reach it (the new file\'s own tests and every caller\'s). If none can, or they mock the ' +
          'new file, add it to ALLOWED_IMPORTERS in src/composition/test/gitMirrorImporters7120.test.ts with a note ' +
          'saying why. If one can, keep the call out of the test path (a slot, a hook, or a registration made outside ' +
          'tests only, as nodeWrittenSubscriber.ts is) before you add it.',
      ).toEqual([]);
      expect(
        gone,
        `${gone.join(', ')} no longer import(s) ${target}: remove it from ALLOWED_IMPORTERS in ` +
          'src/composition/test/gitMirrorImporters7120.test.ts, so a new importer in its place is seen.',
      ).toEqual([]);
    });
  }

  it('control: the scanner finds each import form, follows a re-export, and leaves out type-only statements', () => {
    const sample = [
      "import { a } from './static.js';",
      'import {',
      '  b,',
      '  type C,',
      "} from './multiline.js';",
      "import * as ns from './namespace.js';",
      "import d, { e } from './default.js';",
      "import './sideEffect.js';",
      "export { f } from './reexport.js';",
      "export * from './star.js';",
      "const g = await import('./dynamic.js');",
      "const h = await import(",
      "  '../dynamicMultiline.js'",
      ');',
      "import type { T } from './typeOnly.js';",
      "export type { U } from './typeOnlyExport.js';",
      "import { x } from 'node:fs';",
      "obj.import('./notTheKeyword.js');",
    ].join('\n');
    expect(importsOf(sample)).toEqual(expect.arrayContaining([
      { kind: 'import', specifier: './static.js' },
      { kind: 'import', specifier: './multiline.js' },
      { kind: 'import', specifier: './namespace.js' },
      { kind: 'import', specifier: './default.js' },
      { kind: 'side-effect', specifier: './sideEffect.js' },
      { kind: 'export-from', specifier: './reexport.js' },
      { kind: 'export-from', specifier: './star.js' },
      { kind: 'dynamic', specifier: './dynamic.js' },
      { kind: 'dynamic', specifier: '../dynamicMultiline.js' },
    ]));
    const specifiers = importsOf(sample).map((r) => r.specifier);
    expect(specifiers).not.toContain('./typeOnly.js');
    expect(specifiers).not.toContain('./typeOnlyExport.js');
    expect(specifiers).not.toContain('node:fs');
    expect(specifiers).not.toContain('./notTheKeyword.js');

    // A door: `b.ts` re-exports `target.ts`, `c.ts` imports `b.ts`; `d.ts` imports `b.ts`'s neighbour only.
    const doors = new Map<string, ImportRef[]>([
      ['src/x/b.ts', importsOf("export { t } from './target.js';")],
      ['src/x/c.ts', importsOf("import { t } from './b.js';")],
      ['src/y/d.ts', importsOf("import { t } from '../x/other.js';")],
    ]);
    expect(importersOf('src/x/target.ts', doors)).toEqual(['src/x/b.ts', 'src/x/c.ts']);
  });

  it('control (#7437): a comment inside an import or export list does not hide the importer', () => {
    const sample = [
      'import {',
      "  a, // don't call this",
      "} from './quoteInImport.js';",
      'import {',
      '  b, // first; then the rest',
      "} from './semicolonInImport.js';",
      'export {',
      "  c, // don't call this; ever",
      "} from './commentInExport.js';",
      "const d = await import(/* the mirror's file; */ './commentInDynamic.js');",
    ].join('\n');
    expect(importsOf(sample)).toEqual(expect.arrayContaining([
      { kind: 'import', specifier: './quoteInImport.js' },
      { kind: 'import', specifier: './semicolonInImport.js' },
      { kind: 'export-from', specifier: './commentInExport.js' },
      { kind: 'dynamic', specifier: './commentInDynamic.js' },
    ]));
  });

  it('control (#7437): an extensionless or directory specifier names the file it resolves to', () => {
    const graph = new Map<string, ImportRef[]>([
      ['src/x/extensionless.ts', importsOf("import { t } from './target';")],
      ['src/x/door.ts', importsOf("export * from './target';")],
      ['src/x/behindDoor.ts', importsOf("import { t } from './door';")],
      ['src/y/dynamic.ts', importsOf("await import('../x/target');")],
    ]);
    expect(importersOf('src/x/target.ts', graph)).toEqual([
      'src/x/behindDoor.ts',
      'src/x/door.ts',
      'src/x/extensionless.ts',
      'src/y/dynamic.ts',
    ]);
    const directory = new Map<string, ImportRef[]>([['src/y/e.ts', importsOf("import { t } from '../x';")]]);
    expect(importersOf('src/x/index.ts', directory)).toEqual(['src/y/e.ts']);
  });
});
