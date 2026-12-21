/**
 * #7688: every `beforeAll` of the shared setup file cold-imports a module graph, which on a loaded host takes longer than
 * vitest's 10 s default and fails the whole test file in setup. Each one carries the file's own limit.
 * Read from the syntax tree, so layout and line endings do not matter.
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const file = ts.createSourceFile('registerHooks.ts', readFileSync(new URL('./registerHooks.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const nodes: ts.Node[] = [];
const collect = (node: ts.Node) => { nodes.push(node); ts.forEachChild(node, collect); };
collect(file);

describe('#7688 the setup hooks of registerHooks.ts', () => {
  it('each beforeAll passes the cold-import limit', () => {
    const hooks = nodes.filter((n): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText() === 'beforeAll');
    expect(hooks.length).toBeGreaterThan(0);
    expect(hooks.map((h) => h.arguments[1]?.getText())).toEqual(hooks.map(() => 'COLD_IMPORT_HOOK_TIMEOUT_MS'));
  });

  it('the limit is at least the 120 s the measurement calls for', () => {
    const limit = nodes.find((n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && n.name.getText() === 'COLD_IMPORT_HOOK_TIMEOUT_MS');
    expect(Number(limit?.initializer?.getText().replace(/_/g, ''))).toBeGreaterThanOrEqual(120_000);
  });
});
