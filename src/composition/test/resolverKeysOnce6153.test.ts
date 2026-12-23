/**
 * #6153, #7519: no field of `Query`, `Mutation`, `Node` or any type a module's `composedResolvers` names is defined
 * twice in the composed resolver map.
 *
 * The composed map (`src/composition/api/graphql/schema/resolvers.ts`) builds those types by spreading the maps of many
 * modules into one object, then merges the manifests' `composedResolvers` in. A key that two spreads define is not an
 * error there: the later silently wins, and the earlier resolver is never served. This test reads the source with the
 * TypeScript parser, takes every spread and every key written directly inside each type's block (and inside
 * `typeResolvers`' block, which `Node` spreads), loads each spread object the way the composed map does (an imported
 * name from its module, `auth` through its manifest), adds what each manifest states for the type, and fails naming the
 * key and every object that defines it.
 *
 * A spread the test cannot resolve (another expression form, a name that is neither imported nor a manifest) fails the
 * test, so a new form of spread is never skipped.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { objectTypeNames, withComposedResolvers } from '../api/graphql/schema/composedResolvers.js';
import { withBranchNodeGuard } from '../../modules/core/api/graphql/schema/branchNodeFields.js';
import { withInstallConcealment } from '../../modules/core/api/graphql/schema/installConcealment.js';
import { withInheritedNodeProjection } from '../../modules/core/api/graphql/schema/resolvers.inheritedNode.js';
import { moduleManifests, modules } from '../modules.js';

const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../api/graphql/schema');

const parsed = (name: string) => {
  const file = resolve(SCHEMA_DIR, name);
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
};
const composedMap = parsed('resolvers.ts');
const typeMap = parsed('resolvers.types.ts');

/** `Query`, `Mutation`, `Node`, and every type a manifest adds to. */
const TYPES = [...new Set(['Query', 'Mutation', 'Node', ...modules.flatMap((m) => Object.keys(m.composedResolvers ?? {}))])];

/** Keys that are defined twice on purpose, with the reason. None today. */
const KNOWN_OVERRIDES: Record<string, Record<string, string>> = {};

type Definer = { label: string; keys: string[] };

/** The Node guards add fields of their own, so they are applied to the definers' keys as the composed map does. */
const guarded = (type: string, fields: Record<string, () => null>): object =>
  type === 'Node' ? withInstallConcealment(withBranchNodeGuard(withInheritedNodeProjection(fields))) : fields;

/** Every imported name of a file, with the specifier it is imported from. */
function importedNames(source: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  for (const st of source.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const bindings = st.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) out.set(el.name.text, st.moduleSpecifier.text);
    }
  }
  return out;
}

/** The object literal a file declares under `name`, if it does. */
function literalNamed(source: ts.SourceFile, name: string): ts.ObjectLiteralExpression {
  for (const st of source.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer && ts.isObjectLiteralExpression(d.initializer)) return d.initializer;
    }
  }
  throw new Error(`${source.fileName} declares no \`${name}\` object literal`);
}

/** The `Type: { … }` block of a map literal, or null when the map has no key for the type. */
function blockOf(map: ts.ObjectLiteralExpression, type: string, source: ts.SourceFile): ts.ObjectLiteralExpression | null {
  for (const p of map.properties) {
    if (!p.name || p.name.getText(source) !== type) continue;
    if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)) return p.initializer;
    throw new Error(`${type}: \`${p.getText(source)}\` is not a block this test reads; teach it the form`);
  }
  return null;
}

async function imported(source: ts.SourceFile, name: string): Promise<unknown> {
  const spec = importedNames(source).get(name);
  if (!spec) return undefined;
  const mod = await import(pathToFileURL(resolve(dirname(source.fileName), spec.replace(/\.js$/, '.ts'))).href);
  return mod[name];
}

/** What the members of one type block define. */
async function definersIn(type: string, block: ts.ObjectLiteralExpression, source: ts.SourceFile): Promise<Definer[]> {
  const definers: Definer[] = [];
  const direct: string[] = [];
  for (const p of block.properties) {
    if (ts.isSpreadAssignment(p) && ts.isCallExpression(p.expression)) {
      // #6898: `...guardNodeFieldsFromAbove(mergeResolverMaps('Node', { … }, composedFieldsOf(…)))`. The literal is read here;
      // the modules' fields are added from the manifests (definersOf).
      const call = p.expression.getText(source);
      const merge = p.expression.arguments[0];
      if (p.expression.expression.getText(source) !== 'guardNodeFieldsFromAbove' || !merge || !ts.isCallExpression(merge)
        || merge.expression.getText(source) !== 'mergeResolverMaps' || merge.arguments.length !== 3
        || !ts.isObjectLiteralExpression(merge.arguments[1]!) || !merge.arguments[2]!.getText(source).startsWith('composedFieldsOf(')) {
        throw new Error(`${type}: the spread \`...${call}\` is of a form this test does not resolve; teach it the form`);
      }
      definers.push(...await definersIn(type, merge.arguments[1], source));
    } else if (ts.isSpreadAssignment(p)) {
      const label = p.expression.getText(source);
      const e = p.expression;
      let obj: unknown;
      if (label === `typeResolvers.${type}`) {
        // Read from its own source, so a spread inside it is seen too.
        const inner = blockOf(literalNamed(typeMap, 'typeResolvers'), type, typeMap);
        if (inner) { definers.push(...await definersIn(type, inner, typeMap)); continue; }
      } else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
        // `const auth = moduleManifests.auth.graphql.resolvers` in the composed map.
        const from = e.expression.text === 'auth' ? moduleManifests.auth.graphql.resolvers : await imported(source, e.expression.text);
        obj = (from as Record<string, unknown> | undefined)?.[e.name.text];
      } else if (ts.isIdentifier(e)) {
        obj = await imported(source, e.text);
      }
      if (!obj || typeof obj !== 'object') throw new Error(`${type}: the spread \`...${label}\` is of a form this test does not resolve; teach it the form`);
      definers.push({ label, keys: Object.keys(obj) });
    } else if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isShorthandPropertyAssignment(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      direct.push(p.name.text);
    } else {
      throw new Error(`${type}: a member \`${p.getText(source)}\` this test does not read; teach it the form`);
    }
  }
  definers.push({ label: `(written directly in ${source.fileName.split('/').pop()})`, keys: direct });
  return definers;
}

async function definersOf(type: string): Promise<Definer[]> {
  const block = blockOf(literalNamed(composedMap, 'ownResolvers'), type, composedMap);
  // `Node` has no block of its own in the composed map: it comes with `...typeResolvers` (#6898).
  const typed = block ? null : blockOf(literalNamed(typeMap, 'typeResolvers'), type, typeMap);
  const own = block ? await definersIn(type, block, composedMap) : typed ? await definersIn(type, typed, typeMap) : [];
  const fromModules = modules.flatMap((m) => {
    const fields = m.composedResolvers?.[type];
    return fields ? [{ label: `module ${m.name}`, keys: Object.keys(fields) }] : [];
  });
  return [...own, ...fromModules];
}

describe('the composed resolver map defines each field of a merged type once', () => {
  it.each(TYPES)('%s: no key has more than one definer', async (type) => {
    const definers = await definersOf(type);
    const byKey = new Map<string, string[]>();
    for (const d of definers) for (const k of d.keys) byKey.set(k, [...(byKey.get(k) ?? []), d.label]);
    const known = KNOWN_OVERRIDES[type] ?? {};
    const twice = [...byKey].filter(([k, labels]) => labels.length > 1 && !(k in known));
    expect(twice.map(([k, labels]) => `${type}.${k} is defined by ${labels.join(', ')}`)).toEqual([]);
    // Every known override is still one, so the list cannot go stale.
    for (const k of Object.keys(known)) expect([k, (byKey.get(k) ?? []).length > 1]).toEqual([k, true]);
    // The definers read here are the whole type: their keys, behind the guards the map puts on the type, are exactly
    // the composed map's keys.
    const defined = Object.fromEntries([...byKey.keys()].map((k) => [k, () => null]));
    expect(Object.keys(guarded(type, defined)).sort()).toEqual(Object.keys((resolvers as Record<string, object>)[type]).sort());
  });
});

describe('#7519 the composition merges the modules\' composedResolvers by type name', () => {
  const names = objectTypeNames(typeDefs);
  const module = (name: string, composedResolvers: Record<string, Record<string, unknown>>) => ({ name, composedResolvers });
  const one = () => 1;
  const two = () => 2;

  it('adds every type a module states, and leaves the map it was given alone', () => {
    const base = { Query: { a: one } };
    const merged = withComposedResolvers(base, [module('m', { Query: { b: two }, Agent: { c: one } })], names);
    expect(merged).toEqual({ Query: { a: one, b: two }, Agent: { c: one } });
    expect(base).toEqual({ Query: { a: one } });
  });

  it('refuses a type the schema does not declare as an object type', () => {
    for (const stray of ['Nodes', 'DateTime']) {
      expect(() => withComposedResolvers({}, [module('m', { [stray]: { a: one } })], names))
        .toThrow(new RegExp(`Module m: composedResolvers names ${stray}, which the schema does not declare`));
    }
  });

  it.each(TYPES)('refuses a %s field the map already defines, and one two modules state', (type) => {
    expect(() => withComposedResolvers({ [type]: { x: one } }, [module('m', { [type]: { x: two } })], names)).toThrow(`m.${type}: the field x`);
    expect(() => withComposedResolvers({}, [module('a', { [type]: { x: one } }), module('b', { [type]: { x: two } })], names)).toThrow(`b.${type}: the field x`);
  });

  it('every type specs states is in the composed map with specs\' resolvers', () => {
    const map = resolvers as unknown as Record<string, Record<string, unknown>>;
    for (const [type, fields] of Object.entries(moduleManifests.specs.composedResolvers)) {
      for (const field of Object.keys(fields)) expect(map[type][field], `${type}.${field}`).toBeTypeOf('function');
    }
  });
});
