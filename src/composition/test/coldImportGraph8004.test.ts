/**
 * The setup's cold imports stay small (hadron-server#8004). Six `beforeAll` hooks of the test setup
 * (`src/composition/test/fillComposition.ts`: 1 + 1, `src/modules/analytics/test/fill.ts`: 1, `src/tools/gh/test/fill.ts`: 1, `src/modules/platform/test/fill.ts`: 2, `src/modules/team/test/fill.ts`: 1)
 * import a module before every test file. On a loaded host that load outlasted vitest's 10 s hook default and failed
 * whole files in setup (#7688),
 * because three of the hooks reached most of the tree for one error class each: the GraphQL admission plugin through the
 * module manifest, the asset upload path through the object store, the attested-write checks through the GraphQL
 * helpers, and the git mirror's writers.
 *
 * This walks each hook's static VALUE imports (a type-only import is erased by the transform and loads nothing; a
 * dynamic `import()` loads only when called) and pins two things: none of those heavy files is reachable again, and
 * each hook's graph stays under a ceiling with room for ordinary growth. A failure names the chain that reaches the
 * file, so the fix is to import the light file (the error class on its own) or to load the heavy one on the call.
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The module each hook imports, and a ceiling on its project files: about twice the count on main of 2026-12-23, so ordinary
 * growth passes. The heavy files below are the real guard; on main before #8004 the last two entries reached 541 and 114.
 */
const HOOK_ENTRIES: ReadonlyArray<{ hook: string; entry: string; maxFiles: number }> = [
  { hook: 'platform/test/fill.ts ownedNodeFamilies', entry: 'src/modules/platform/lib/ownedNodeFamilies.ts', maxFiles: 40 },
  { hook: 'platform/test/fill.ts chatEncryption', entry: 'src/modules/platform/lib/chatEncryption.ts', maxFiles: 35 },
  { hook: 'analytics/test/fill.ts usageRecorder', entry: 'src/modules/analytics/lib/usageRecorder.ts', maxFiles: 25 },
  { hook: 'tools/gh/test/fill.ts nodesMovedFiller', entry: 'src/tools/gh/integrations/github/nodesMovedFiller.ts', maxFiles: 15 },
  { hook: 'team/test/fill.ts hostKey', entry: 'src/modules/team/lib/hostOperations/hostKey.ts', maxFiles: 25 },
  { hook: 'fillComposition.ts clientErrorMappings', entry: 'src/composition/api/graphql/clientErrorMappings.ts', maxFiles: 85 },
  { hook: 'fillComposition.ts toolRefusals', entry: 'src/composition/mcp/toolRefusals.ts', maxFiles: 90 },
];

/** Files that pull most of the tree. Before #8004 each was reached by one of the hooks above. */
const HEAVY = [
  'src/composition/modules.ts',
  'src/composition/api/graphql/admissionComplexity.ts',
  'src/modules/core/api/graphql/schema/resolvers.helpers.ts',
  'src/modules/core/controller/operations/beginAssetUpload.ts',
  'src/modules/core/integrations/objectstore/index.ts',
  'src/modules/core/lib/authoringAttestation.ts',
  'src/modules/core/lib/taskUsed.ts',
  'src/tools/gh/integrations/github/gitMirrorCheckout.ts',
  'src/tools/gh/integrations/github/writeNodeToGit.ts',
  'src/tools/gh/integrations/github/nodeWrittenSubscriber.ts',
  'src/tools/gh/integrations/github/rootPages.ts',
];

/** The generated client's entry: over 2 MB, the schema inlined (#8064). Its error classes and `sql` are in `shared/integrations/db/prismaRuntime.ts`. */
const CLIENT = path.normalize('src/generated/prisma/index.js');

/** True when a declaration's bindings are all types, so the transform erases the import. */
function typeOnly(clause: ts.ImportClause | undefined): boolean {
  if (!clause) return false; // `import './x.js'` runs the file
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const b = clause.namedBindings;
  if (!b || ts.isNamespaceImport(b)) return false;
  return b.elements.length > 0 && b.elements.every((e) => e.isTypeOnly);
}

/** The project files a file loads statically, resolved from `.js` specifiers to the `.ts` sources. */
function staticImports(file: string): string[] {
  const src = ts.createSourceFile(file, readFileSync(path.join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, false);
  const out: string[] = [];
  for (const st of src.statements) {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(st) && !typeOnly(st.importClause)) spec = st.moduleSpecifier;
    else if (ts.isExportDeclaration(st) && st.moduleSpecifier && !st.isTypeOnly) {
      const c = st.exportClause;
      if (!c || !ts.isNamedExports(c) || !c.elements.every((e) => e.isTypeOnly)) spec = st.moduleSpecifier;
    }
    if (!spec || !ts.isStringLiteral(spec) || !spec.text.startsWith('.')) continue;
    const base = path.join(path.dirname(file), spec.text);
    if (path.normalize(base) === CLIENT) {
      out.push(CLIENT);
      continue;
    }
    const hit = [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '/index.ts'), `${base}.ts`, path.join(base, 'index.ts')]
      .find((c) => existsSync(path.join(ROOT, c)));
    if (hit) out.push(path.normalize(hit));
  }
  return out;
}

/** Every project file the entry loads statically, each with the chain that first reached it. */
function graph(entry: string): Map<string, string[]> {
  const via = new Map<string, string[]>([[entry, [entry]]]);
  const queue = [entry];
  while (queue.length) {
    const f = queue.shift()!;
    if (f === CLIENT) continue;
    for (const g of staticImports(f)) {
      if (via.has(g)) continue;
      via.set(g, [...via.get(f)!, g]);
      queue.push(g);
    }
  }
  return via;
}

describe('the test setup hooks import small graphs (#8004)', () => {
  it.each(HOOK_ENTRIES)('$hook reaches none of the heavy files and at most $maxFiles project files', ({ entry, maxFiles }) => {
    const g = graph(entry);
    const reached = HEAVY.filter((h) => g.has(h)).map((h) => g.get(h)!.join(' -> '));
    expect(reached, 'a heavy file is reachable; import the light file or load it on the call').toEqual([]);
    expect(g.size, `${entry} loads ${g.size} project files`).toBeLessThanOrEqual(maxFiles);
  });

  // #8064: nothing the setup evaluates or a hook imports loads the generated client, so a test file that uses no database never does.
  // `fillAboveCore.ts` and `core/test/fill.ts` stand for the setup files' static imports; the hooks' imports are the entries above.
  const SETUP = ['src/composition/test/fillAboveCore.ts', 'src/modules/core/test/fill.ts', ...HOOK_ENTRIES.map((h) => h.entry)];
  it.each(SETUP)('%s does not load the generated client', (entry) => {
    expect(graph(entry).get(CLIENT)?.join(' -> ')).toBeUndefined();
  });

  it('the walk sees through the re-exports that keep the old import paths working', () => {
    // Guards the walker itself: a re-export is an edge, so the old homes still reach the light files.
    expect(graph('src/composition/api/graphql/admissionComplexity.ts').has('src/composition/api/graphql/queryTooComplexError.ts')).toBe(true);
    expect(graph('src/modules/core/lib/taskUsed.ts').has('src/modules/core/lib/attestationRefusal.ts')).toBe(true);
    // #6899 PR 4: `admissionComplexity.ts` no longer loads the manifests (a memory-only server builds its own tables); the full
    // server's tables do.
    expect(graph('src/composition/api/graphql/fullAdmissionTables.ts').has('src/composition/modules.ts')).toBe(true);
  });
});
