/**
 * The owner of every GraphQL field (hadron-server#7910, slice 1 of #7906, part of #6153). Read-only: it serves nothing
 * and changes nothing; `export-surface.ts` writes its two results beside the SDL files:
 *
 * - `graphql-owners.json`: `{ "Query": { "<field>": "<module>" }, "Mutation": { ... } }`, the root fields of `/graphql`
 *   only. It is the clients' contract (a client's one sending function reads it to pick an endpoint); nothing else is
 *   in it, so a client has nothing else to depend on.
 * - `graphql-inventory.json`: for the slices that move schema text (2 to 5): the module of every field of every type,
 *   each type's home, the table agreement, and the upward fields. Its shape is the slices' and may change; no client
 *   reads it.
 *
 * **How a field gets its module.** The composed resolver map (`resolvers`, what `/graphql` serves) is read field by
 * field, and each field's function is looked up by identity:
 *
 * 1. a module's manifest (`graphql.resolvers`, `composedResolvers`) says which module states the field;
 * 2. else the function is an export of a file under `src/modules/<name>/**` `/api/graphql/` (or `src/tools/gh/`): that
 *    module answers it. A function found in files of two modules is refused;
 * 3. else the composition wrote it inline (`resolvers.ts`, `resolvers.serverInfo.ts`, `resolvers.types.ts`): it is
 *    listed under the module it WOULD MOVE TO, the highest module among the imports its body (and the local helpers it
 *    calls) uses and the tables it reads (`table-owners.tsv`), and marked `composition: true`. A body that uses neither
 *    (`s => s.fromAddress`) goes with its type;
 * 4. a field with no resolver is a property read and goes with its type.
 *
 * A root field it cannot attribute fails the script with the field's name; it never guesses. So does a field two
 * modules both claim. The table's module is where the field WILL be served: until its endpoint exists `/graphql` is
 * the only address.
 *
 * **A type's home** is, in this order (`homeBy` in the inventory): the module whose schema text states the type today
 * (`schema-text`: auth, core); else the module of most of its fields that have a resolver, the lowest module on a tie
 * (`fields`; the gate of #7910, item 3); else the lowest module among the root fields and the types that return it
 * (`returned-by`). The schema text comes first because the fields the composition adds to a type (`extend type
 * Organization`) are the upward ones and must not outvote the module that states it. `table-owners.tsv` owns tables,
 * not GraphQL types, so it is not the rule; for a type that has a table of its own name the inventory prints whether
 * the two agree (report only). A type that still has no home is refused unless it is in `HOMELESS_TYPES` (#7926).
 *
 * **An upward field** is a field whose module is above its type's home: the field the type's own endpoint cannot
 * serve.
 *
 * Run through `pnpm modules:surface` only: the imports below need tsx.
 */
import { unguardedResolver } from '../../src/modules/core/lib/auth/metadataOnlyRecord.js';
import { PAGE_OF } from '../../src/shared/api/graphql/pageBounds.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { buildSchema, getNamedType, isInterfaceType, isObjectType, Kind, parse, type GraphQLInterfaceType, type GraphQLObjectType } from 'graphql';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SRC = join(REPO, 'src');
const COMPOSITION_SCHEMA = join(SRC, 'composition/api/graphql/schema');

/**
 * The modules, lowest first: `FOLDERS` of `report-boundaries.mjs` without `shared` and `composition` (a test holds the
 * two equal). A rank decides "above" and the tie of a type's home.
 */
export const MODULE_ORDER = ['auth', 'core', 'specs', 'platform', 'proj', 'team', 'chatbot', 'analytics', 'fed', 'billing', 'tools/gh'] as const;
export type OwnerModule = (typeof MODULE_ORDER)[number];
/** The rank of a module in `MODULE_ORDER`. A name outside it is a mistake in the input, not the lowest module (#7926). */
const rankOf = (module: string): number => {
  const rank = MODULE_ORDER.indexOf(module as OwnerModule);
  if (rank < 0) throw new Error(`The module "${module}" is not in MODULE_ORDER (${MODULE_ORDER.join(', ')}): it cannot be ranked.`);
  return rank;
};

/**
 * The types that have no home today (#7926): the schema text of no module states them, none of their fields has a
 * resolver and nothing returns them from a field that has an owner. They are emitted with `home: null` and their fields
 * with module `''`. Any other type without a home fails the script. So does a type here that has found a home, and one
 * that is no longer in the schema (#8065): a line of the list that is not true fails, so the list is kept true by the
 * script, though it is still a list somebody edits.
 */
export const HOMELESS_TYPES: readonly string[] = [
  'AgentAIConfig',
  'AppAIConfig',
  // Declared in the SDL, returned by no field since regenerateAppKey answers AppKeyRegenerated (80bb27dde8): dead text.
  // Removing it changes the served schema, so it is not this tooling's to do; when it goes, this line goes with it
  // (the script fails on a listed type that is no longer in the schema, #8065).
  'AppCreated',
];

export interface FieldOwner {
  module: string;
  /** Written in the composition; `module` is where it would move to. */
  composition?: true;
  /** No resolver: a property read, so it goes with its type. */
  property?: true;
}

export interface TypeEntry {
  kind: 'object' | 'interface';
  home: string | null;
  /** How the home was found. */
  homeBy: 'fields' | 'schema-text' | 'returned-by' | 'none';
  /** The module whose schema text states the type today (`composition` for the composition's own text). */
  schemaText: string;
  /** Fields with a resolver, per module. */
  counts: Record<string, number>;
  /** When a table has the type's name: its owner and whether it is the home. Report only. */
  table?: { model: string; owner: string; agrees: boolean | null };
  fields: Record<string, FieldOwner>;
}

export interface UpwardField { type: string; field: string; module: string; home: string }

export interface Owners {
  owners: { Query: Record<string, string>; Mutation: Record<string, string> };
  inventory: {
    roots: Record<string, Record<string, FieldOwner>>;
    types: Record<string, TypeEntry>;
    upward: UpwardField[];
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Where a file belongs

/** The module a repo path belongs to, `shared`, `composition` or null (outside `src/`, or a package). */
function folderOfPath(path: string): string | null {
  const rel = relative(REPO, path).split(sep).join('/');
  const m = /^src\/(?:modules\/([^/]+)|(shared|composition)|(tools\/gh))\//.exec(rel);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

/** The source files whose exports state resolvers: `api/graphql` of each module, and the gh tool's schema folder. */
function resolverFiles(): string[] {
  const out: string[] = [];
  const roots = [
    ...readdirSync(join(SRC, 'modules')).map((name) => join(SRC, 'modules', name, 'api/graphql')),
    join(SRC, 'tools/gh/api/graphql'),
  ];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const file of walk(root)) {
      if (file.endsWith('.ts') && !file.endsWith('.d.ts') && !/\.test\.ts$/.test(file) && !/\/(?:test|__golden__|__fixtures__)\//.test(file)) out.push(file);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Function identity: which module's code a resolver function is

type Index = Map<unknown, Set<string>>;

function record(index: Index, fn: unknown, module: string): void {
  let set = index.get(fn);
  if (!set) index.set(fn, set = new Set());
  set.add(module);
}

function visit(index: Index, value: unknown, module: string, depth: number, seen: Set<object>): void {
  if (typeof value === 'function') { record(index, value, module); return; }
  if (!value || typeof value !== 'object' || depth > 3 || seen.has(value)) return;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return;
  seen.add(value);
  for (const inner of Object.values(value)) visit(index, inner, module, depth + 1, seen);
}

async function buildIndex(manifests: ReadonlyArray<{ name: string; graphql?: { resolvers: object }; composedResolvers?: object }>): Promise<Index> {
  const index: Index = new Map();
  // One `seen` set per module, not one for all: an object two modules both reach (a shared map) must be recorded for
  // each of them, or the second claim is skipped and a double claim goes unseen (#7926).
  const seenBy = new Map<string, Set<object>>();
  const seenOf = (module: string): Set<object> => { let set = seenBy.get(module); if (!set) seenBy.set(module, set = new Set()); return set; };
  for (const manifest of manifests) {
    visit(index, manifest.graphql?.resolvers, manifest.name, 0, seenOf(manifest.name));
    visit(index, manifest.composedResolvers, manifest.name, 0, seenOf(manifest.name));
  }
  for (const file of resolverFiles()) {
    const module = folderOfPath(file);
    if (!module || module === 'shared' || module === 'composition') continue;
    const exported = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    for (const value of Object.values(exported)) visit(index, value, module, 0, seenOf(module));
  }
  return index;
}

// ---------------------------------------------------------------------------------------------------------------------
// A field the composition wrote: the module it would move to

/** `table-owners.tsv`: model name to the owner of its table. */
function tableOwners(): Map<string, string> {
  return parseTableOwners(readFileSync(join(REPO, 'scripts/modules/table-owners.tsv'), 'utf8'));
}

/** The rows of a `table-owners.tsv` text. Exported for the test of its header check (#7926). */
export function parseTableOwners(text: string): Map<string, string> {
  // `\r?\n`: a CRLF file must not leave a `\r` on its last column. The line numbers are the file's (blank lines are skipped, not renumbered).
  const lines = text.split(/\r?\n/);
  const header = lines[0];
  // The columns are read by position: a file whose layout moved must fail here and not give every table a wrong owner.
  const columns = header.split('\t');
  if (columns[0] !== 'model' || columns[2] !== 'owner') {
    throw new Error(`scripts/modules/table-owners.tsv must have "model" as its first column and "owner" as its third; the header is "${header}".`);
  }
  const owners = new Map<string, string>();
  lines.forEach((line, at) => {
    if (at === 0 || !line) return;
    const row = line.split('\t');
    // A row shorter than the header has lost a column: the owner it names may be another column's value (#8065).
    if (row.length < columns.length) throw new Error(`scripts/modules/table-owners.tsv line ${at + 1} has ${row.length} columns and the header has ${columns.length}: "${line}".`);
    if (owners.has(row[0])) throw new Error(`scripts/modules/table-owners.tsv lists the model "${row[0]}" twice (line ${at + 1}): its owner cannot be decided.`);
    owners.set(row[0], row[2]);
  });
  return owners;
}

interface SourceFile {
  path: string;
  source: ts.SourceFile;
  imports: Map<string, string>;
  declarations: Map<string, ts.Node>;
}

const sourceFiles = new Map<string, SourceFile>();

function load(path: string): SourceFile {
  let file = sourceFiles.get(path);
  if (file) return file;
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const imports = new Map<string, string>();
  const declarations = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    // A type-only import (`import type`, or `type X` in the braces) is no dependency of the code that runs.
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause && !statement.importClause.isTypeOnly) {
      const spec = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause.name) imports.set(clause.name.text, spec);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) { for (const element of bindings.elements) if (!element.isTypeOnly) imports.set(element.name.text, spec); }
      else if (bindings && ts.isNamespaceImport(bindings)) imports.set(bindings.name.text, spec);
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      declarations.set(statement.name.text, statement);
    } else if (ts.isClassDeclaration(statement) && statement.name) {
      declarations.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) declarations.set(declaration.name.text, declaration);
      }
    }
  }
  file = { path, source, imports, declarations };
  sourceFiles.set(path, file);
  return file;
}

/** The module an import specifier, written in `from`, names; `shared`, `composition`, a package and a type-only path give null. */
function moduleOfSpecifier(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const folder = folderOfPath(resolve(dirname(from), spec));
  return folder && folder !== 'shared' && folder !== 'composition' ? folder : null;
}

/** The name a property is written with, or null for a computed key. */
function keyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;
}

/** The modules a piece of source depends on: its imports, through the local helpers it calls, and the tables it reads. */
function dependencies(file: SourceFile, root: ts.Node, owners: Map<string, string>): Set<string> {
  const found = new Set<string>();
  const done = new Set<ts.Node>();
  const scan = (node: ts.Node): void => {
    if (done.has(node)) return;
    done.add(node);
    const visitNode = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        const parent = n.parent;
        const isName = (ts.isPropertyAccessExpression(parent) && parent.name === n)
          || (ts.isPropertyAssignment(parent) && parent.name === n)
          || (ts.isMethodDeclaration(parent) && parent.name === n);
        if (!isName) {
          const spec = file.imports.get(n.text);
          if (spec) { const module = moduleOfSpecifier(file.path, spec); if (module) found.add(module); }
          else { const declared = file.declarations.get(n.text); if (declared) scan(declared); }
        }
      } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = n.arguments[0];
        if (arg && ts.isStringLiteral(arg)) { const module = moduleOfSpecifier(file.path, arg.text); if (module) found.add(module); }
      } else if (ts.isPropertyAccessExpression(n)) {
        // `ctx.db.agent`, `tx.db.app`: the model's table has an owner.
        const base = n.expression;
        const isDb = (ts.isPropertyAccessExpression(base) && base.name.text === 'db') || (ts.isIdentifier(base) && base.text === 'db');
        if (isDb) {
          const owner = owners.get(n.name.text.charAt(0).toUpperCase() + n.name.text.slice(1));
          if (owner) found.add(owner);
        }
      }
      ts.forEachChild(n, visitNode);
    };
    visitNode(node);
  };
  scan(root);
  return found;
}

const highest = (modules: Iterable<string>): string | null => {
  let best: string | null = null;
  for (const module of modules) if (rankOf(module) > (best === null ? -1 : rankOf(best))) best = module;
  return best;
};

const COMPOSITION_FILES = ['resolvers.ts', 'resolvers.serverInfo.ts', 'resolvers.types.ts'];

/**
 * The composition's own exports that hold resolver functions (a map built in a loop, as `memberWithheldAppColumns` is),
 * by function: the file and the exported name, so the declaration can be read when the function is not written as a
 * property.
 */
async function compositionExports(): Promise<Map<unknown, { file: string; name: string }>> {
  // The narrowest export that holds the function: the aggregate maps (`resolvers`, `typeResolvers`) hold every field.
  const out = new Map<unknown, { file: string; name: string; size: number }>();
  for (const name of COMPOSITION_FILES) {
    const path = join(COMPOSITION_SCHEMA, name);
    const exported = (await import(pathToFileURL(path).href)) as Record<string, unknown>;
    for (const [exportName, value] of Object.entries(exported)) {
      const found: Index = new Map();
      visit(found, value, exportName, 0, new Set());
      for (const fn of found.keys()) {
        const before = out.get(fn);
        if (!before || found.size < before.size) out.set(fn, { file: path, name: exportName, size: found.size });
      }
    }
  }
  return out;
}

interface Written { file: SourceFile; node: ts.Node }

/**
 * The composition fields, read once per process (#7926). The cache has no key: a run that reads other composition files than
 * the real ones (a test that plants one) must call `resetCompositionCaches()` first and after, or it reads the first run's.
 */
let writtenIndex: Map<string, Written[]> | null = null;

/** How many parsed composition files and how many indexed fields the caches hold: what a test reads to see a reset empty them (#8065). */
export function compositionCacheSize(): { files: number; fields: number } {
  return { files: sourceFiles.size, fields: writtenIndex?.size ?? 0 };
}

/** Forgets the parsed composition files and the field index, so the next run reads the files again (#8065). */
export function resetCompositionCaches(): void {
  writtenIndex = null;
  sourceFiles.clear();
}

/**
 * Every field the composition writes as a property, by `Type.field` (#7926: indexed once, where each field used to
 * walk the three trees). A property of an object literal belongs to the type under which it is written: the nearest
 * enclosing property named for the type whose value is an object or a call, outside any function (`Query: { me: ... }`,
 * `Organization: { ...build() }`). A root field is looked up under `Query` or `Mutation`, so a helper that happens to
 * share a field's name elsewhere in the file is not read as the field.
 */
function writtenFields(): Map<string, Written[]> {
  if (writtenIndex) return writtenIndex;
  const index = new Map<string, Written[]>();
  const add = (key: string, entry: Written): void => { const list = index.get(key); if (list) list.push(entry); else index.set(key, [entry]); };
  for (const name of COMPOSITION_FILES) {
    const file = load(join(COMPOSITION_SCHEMA, name));
    const reached = (node: ts.Node, stopAt: ts.Node): boolean => {
      for (let p: ts.Node | undefined = node.parent; p && p !== stopAt; p = p.parent) if (ts.isFunctionLike(p)) return false;
      return true;
    };
    const collect = (type: string, scope: ts.Node): void => {
      const walkNode = (n: ts.Node): void => {
        if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && n.name) {
          const field = keyName(n.name as ts.PropertyName);
          if (field !== null && reached(n, scope)) add(`${type}.${field}`, { file, node: n });
        }
        ts.forEachChild(n, walkNode);
      };
      walkNode(scope);
    };
    const findTypes = (n: ts.Node): void => {
      if (ts.isPropertyAssignment(n) && (ts.isObjectLiteralExpression(n.initializer) || ts.isCallExpression(n.initializer))) {
        const type = keyName(n.name);
        if (type !== null) collect(type, n.initializer);
      }
      ts.forEachChild(n, findTypes);
    };
    findTypes(file.source);
  }
  writtenIndex = index;
  return index;
}

/** The module a composition-written field would move to, or null when its body uses nothing a module owns. */
function compositionOwner(type: string, field: string, owners: Map<string, string>): { module: string | null } | undefined {
  const hits = writtenFields().get(`${type}.${field}`) ?? [];
  if (hits.length === 0) return undefined;
  if (hits.length > 1) throw new Error(`The field ${type}.${field} is written ${hits.length} times in the composition: it cannot be attributed.`);
  const [{ file, node }] = hits;
  const initializer = ts.isShorthandPropertyAssignment(node) ? node.name : node;
  return { module: highest(dependencies(file, initializer, owners)) };
}

// ---------------------------------------------------------------------------------------------------------------------

type Resolvers = Record<string, Record<string, unknown> | undefined>;


/** What the owners are made from. Handed in so a test can plant a field; the command passes the real server's. */
export interface OwnerInput {
  typeDefs: string;
  /** The types that may have no home; the command passes none and gets `HOMELESS_TYPES`. A test plants its own. */
  homeless?: readonly string[];
  resolvers: object;
  manifests: ReadonlyArray<{ name: string; graphql?: { typeDefs: string; resolvers: object }; composedResolvers?: object }>;
}

export async function collectOwners(input: OwnerInput): Promise<Owners> {
  const index = await buildIndex(input.manifests);
  const tables = tableOwners();
  const fromComposition = await compositionExports();
  const schema = buildSchema(input.typeDefs);
  const roots = new Map<string, string>();
  for (const root of [schema.getQueryType(), schema.getMutationType(), schema.getSubscriptionType()]) if (root) roots.set(root.name, root.name);

  const attribute = (type: string, field: string): FieldOwner | null => {
    // #8700: the metadata-record guard wraps every Memory and App field and owns none of them. A field is the module's whose
    // map holds the guarded function (core guards its own map in place) or the field's own resolver under the guard; a field
    // that had only the default resolver has none.
    const served = (input.resolvers as Resolvers)[type]?.[field];
    const fn = unguardedResolver(served);
    if (typeof fn !== 'function') return null;
    // #9342: a page of a list (`pageOfField`) is the list itself cut into a page, served wherever the list is: its module is
    // the list's. Read from the function, never from the field's name.
    const pageOf = (fn as unknown as Record<string, unknown>)[PAGE_OF];
    if (typeof pageOf === 'string' && pageOf !== field) return attribute(type, pageOf) ?? { module: '', composition: true };
    const composed = input.manifests.filter((m) => (m.composedResolvers as Record<string, Record<string, unknown>> | undefined)?.[type]?.[field] !== undefined);
    const modules = new Set<string>(composed.map((m) => m.name));
    for (const module of [...(index.get(fn) ?? []), ...(served === fn ? [] : index.get(served) ?? [])]) modules.add(module);
    if (modules.size > 1) throw new Error(`The field ${type}.${field} is answered by more than one module (${[...modules].sort().join(', ')}): it cannot be attributed.`);
    if (modules.size === 1) return { module: [...modules][0] };
    let module: string | null;
    const written = compositionOwner(type, field, tables);
    if (written) module = written.module;
    else {
      // Not written as a property: a map the composition builds in a loop and exports, read from its declaration.
      const built = fromComposition.get(fn);
      const declaration = built ? load(built.file).declarations.get(built.name) : undefined;
      if (!built || !declaration) throw new Error(`The field ${type}.${field} is not an export of any module and is not written in the composition: it cannot be attributed.`);
      module = highest(dependencies(load(built.file), declaration, tables));
    }
    return module === null ? { module: '', composition: true } : { module, composition: true };
  };

  const rootFields: Record<string, Record<string, FieldOwner>> = {};
  const owners: Owners['owners'] = { Query: {}, Mutation: {} };
  for (const rootName of roots.keys()) {
    const type = schema.getType(rootName);
    if (!type || !isObjectType(type)) continue;
    rootFields[rootName] = {};
    for (const field of Object.keys(type.getFields()).sort()) {
      const owner = attribute(rootName, field);
      if (!owner) throw new Error(`The root field ${rootName}.${field} has no resolver: it cannot be attributed.`);
      // A root field of the composition that uses nothing a module owns has no module to move to; saying so beats a guess.
      if (owner.module === '') throw new Error(`The root field ${rootName}.${field} is written in the composition and uses nothing a module owns: it cannot be attributed.`);
      rootFields[rootName][field] = owner;
      if (rootName === 'Query' || rootName === 'Mutation') owners[rootName][field] = owner.module;
    }
  }

  // Which schema text states each type today.
  const stated = new Map<string, string>();
  for (const manifest of input.manifests) {
    if (!manifest.graphql) continue;
    // The parser reads the text, so a description, a comment, a `#` inside a string and several declarations on one line are
    // read as GraphQL does (#8065). An extension (`extend type X`) adds to a type and does not state it. Text with no
    // definition (empty, or only comments) is no text to parse; text that does not parse fails, naming the module.
    if (!manifest.graphql.typeDefs.replace(/#.*$/gm, '').trim()) continue;
    let definitions: ReturnType<typeof parse>['definitions'];
    try { definitions = parse(manifest.graphql.typeDefs, { noLocation: true }).definitions; }
    catch (error) { throw new Error(`The schema text of the module "${manifest.name}" does not parse: ${error instanceof Error ? error.message : String(error)}`); }
    for (const definition of definitions) {
      if (definition.kind !== Kind.OBJECT_TYPE_DEFINITION && definition.kind !== Kind.INTERFACE_TYPE_DEFINITION && definition.kind !== Kind.INPUT_OBJECT_TYPE_DEFINITION
        && definition.kind !== Kind.ENUM_TYPE_DEFINITION && definition.kind !== Kind.UNION_TYPE_DEFINITION && definition.kind !== Kind.SCALAR_TYPE_DEFINITION) continue;
      const name = definition.name.value;
      const before = stated.get(name);
      if (before !== undefined) throw new Error(`The type ${name} is declared in the schema text of more than one place (${before} and ${manifest.name}): its home cannot be decided.`);
      stated.set(name, manifest.name);
    }
  }

  const types: Record<string, TypeEntry> = {};
  const named = Object.values(schema.getTypeMap()).filter((t): t is GraphQLObjectType | GraphQLInterfaceType =>
    (isObjectType(t) || isInterfaceType(t)) && !t.name.startsWith('__') && !roots.has(t.name));
  // Who returns a type, for a type with no resolver of its own: the lowest module of a field that names it.
  const returnedBy = new Map<string, Set<string>>();
  const referrers = new Map<string, string[]>();
  const noteReturn = (typeName: string, module: string) => { let s = returnedBy.get(typeName); if (!s) returnedBy.set(typeName, s = new Set()); s.add(module); };
  for (const [rootName, fields] of Object.entries(rootFields)) {
    const rootType = schema.getType(rootName);
    if (!rootType || !isObjectType(rootType)) continue;
    for (const [field, owner] of Object.entries(fields)) noteReturn(getNamedType(rootType.getFields()[field].type).name, owner.module);
  }

  for (const type of named.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const attributed: Record<string, FieldOwner | null> = {};
    const counts: Record<string, number> = {};
    for (const field of Object.keys(type.getFields()).sort()) {
      const owner = attribute(type.name, field);
      attributed[field] = owner;
      if (owner && owner.module) counts[owner.module] = (counts[owner.module] ?? 0) + 1;
    }
    const ranked = Object.entries(counts).sort(([a, x], [b, y]) => y - x || rankOf(a) - rankOf(b));
    let home: string | null = null;
    let homeBy: TypeEntry['homeBy'] = 'none';
    // A type whose text already sits in a module's manifest has that module as its home: the fields the composition adds
    // to it (`extend type Organization`) are the upward ones, and must not outvote the module that states the type.
    if (stated.has(type.name)) { home = stated.get(type.name)!; homeBy = 'schema-text'; }
    else if (ranked.length) { home = ranked[0][0]; homeBy = 'fields'; }
    const fields: Record<string, FieldOwner> = {};
    for (const [field, owner] of Object.entries(attributed)) {
      if (!owner) fields[field] = { module: home ?? '', property: true };
      else if (!owner.module) fields[field] = { module: home ?? '', composition: true };
      else fields[field] = owner;
    }
    const owner = tables.get(type.name);
    types[type.name] = {
      kind: isObjectType(type) ? 'object' : 'interface',
      home, homeBy,
      schemaText: stated.get(type.name) ?? 'composition',
      counts,
      ...(owner ? { table: { model: type.name, owner, agrees: home === null ? null : owner === home } } : {}),
      fields,
    };
    for (const definition of Object.values(type.getFields())) {
      const target = getNamedType(definition.type).name;
      let list = referrers.get(target);
      if (!list) referrers.set(target, list = []);
      if (target !== type.name) list.push(type.name);
    }
  }

  // A type with no resolver and no text of its own follows the types that name it: the lowest module among the root
  // fields that return it and the homes of the types whose fields return it, until nothing changes.
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, entry] of Object.entries(types)) {
      if (entry.home) continue;
      const candidates = [...(returnedBy.get(name) ?? [])];
      for (const referrer of referrers.get(name) ?? []) if (types[referrer]?.home) candidates.push(types[referrer].home!);
      if (!candidates.length) continue;
      entry.home = candidates.sort((a, b) => rankOf(a) - rankOf(b))[0];
      entry.homeBy = 'returned-by';
      for (const field of Object.values(entry.fields)) if (!field.module) field.module = entry.home;
      changed = true;
    }
  }

  // A type with no home has fields with no module, so the table has nothing to say about it. Today three types are in that
  // state; any other is a hole in the table. A listed type that found a home, or that left the schema, is a stale line (#7926, #8065).
  const allowed = new Set(input.homeless ?? HOMELESS_TYPES);
  const holes = Object.entries(types).filter(([name, entry]) => !entry.home && !allowed.has(name)).map(([name]) => name);
  if (holes.length) throw new Error(`No home for ${holes.join(', ')}: no module's schema text states it, none of its fields has a resolver and no field returns it. Give it a home, or list it in HOMELESS_TYPES.`);
  const stale = [...allowed].filter((name) => Object.hasOwn(types, name) && types[name].home);
  if (stale.length) throw new Error(`HOMELESS_TYPES lists ${stale.join(', ')}, which now has a home: remove it from the list.`);
  const gone = [...allowed].filter((name) => !Object.hasOwn(types, name));
  if (gone.length) throw new Error(`HOMELESS_TYPES lists ${gone.join(', ')}, which is not an object or interface type of the schema: remove it from the list.`);

  const upward: UpwardField[] = [];
  for (const [typeName, entry] of Object.entries(types)) {
    if (!entry.home) continue;
    for (const [field, owner] of Object.entries(entry.fields)) {
      if (owner.module && rankOf(owner.module) > rankOf(entry.home)) upward.push({ type: typeName, field, module: owner.module, home: entry.home });
    }
  }
  return { owners, inventory: { roots: rootFields, types, upward } };
}
