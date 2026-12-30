/**
 * #7688: every `beforeAll` of the shared test setup cold-imports a module graph, which on a loaded host takes longer than
 * vitest's 10 s default and fails the whole test file in setup. Each one carries the shared limit. The setup's hooks sit in
 * `fillComposition.ts` and in the modules' own `test/fill.ts` files; each is read from the syntax tree, so layout and line endings do not matter.
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { COLD_IMPORT_HOOK_TIMEOUT_MS } from '../../shared/test/coldImportHookTimeout.js';

const SETUP_FILES = [
  './fillComposition.ts',
  '../../modules/platform/test/fill.ts',
  '../../modules/team/test/fill.ts',
  '../../modules/analytics/test/fill.ts',
  '../../tools/gh/test/fill.ts',
];

function hooksOf(path: string): ts.CallExpression[] {
  const file = ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const hooks: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText() === 'beforeAll') hooks.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hooks;
}

describe('#7688 the setup hooks that cold-import', () => {
  it.each(SETUP_FILES)('each beforeAll of %s passes the cold-import limit', (path) => {
    const hooks = hooksOf(path);
    expect(hooks.length).toBeGreaterThan(0);
    expect(hooks.map((h) => h.arguments[1]?.getText())).toEqual(hooks.map(() => 'COLD_IMPORT_HOOK_TIMEOUT_MS'));
  });

  it('the limit is at least the 30 s the measurement calls for (#8064)', () => {
    expect(COLD_IMPORT_HOOK_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });
});
