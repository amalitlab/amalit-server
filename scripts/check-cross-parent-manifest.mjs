#!/usr/bin/env node
/**
 * #3221 (#1522 S3) - the fail-closed manifest of cross-parent object fields.
 *
 * THE CLASS. #1521 and #1522 found the #552 hole one field at a time: a GraphQL
 * field that returns ANOTHER entity's object hands the caller that entity's
 * field resolvers, which assume the outer query already authorized them. Nothing
 * stopped the next such field from shipping ungated, because nothing knew which
 * fields return another entity or why each one is safe.
 *
 * WHAT THIS PROVES. CLASSIFICATION, NOT AUTHORIZATION. The walk finds every
 * in-scope field and refuses to pass until each carries a reasoned entry in
 * `scripts/cross-parent-manifest.json`. Authorization is carried by the
 * `child-gated` tests the entries name and by the reading of the
 * `parent-implies-child` entries (a §10 seat reads those). A green walk never
 * says a field is safe; it says somebody had to say why.
 *
 * WHAT "IN SCOPE" MEANS (the definition the gate asked the PR to state):
 *   an object-returning field of a NON-ROOT object type whose unwrapped return
 *   type is a different object type that is not listed in `nonEntityTypes`.
 *   - Query / Mutation / Subscription fields are out of scope: nothing resolved
 *     an outer entity before them, so there is no parent gate to lean on; each
 *     is its own root resolver's gate (cor:acl:110:02 is about NESTED fields).
 *   - A self-typed field (`Node.parent: Node`) is out of scope: same type, same
 *     read.
 *   - `*Page.items` IS in scope: it is classified like the list it pages. The
 *     page TYPE is an envelope (a `nonEntityTypes` row); its items are not.
 *   - FAIL CLOSED: a type missing from `nonEntityTypes` counts as an entity, so
 *     a NEW object type's fields all fail until someone either classifies them
 *     or states, in a reviewed row, that the type is an envelope or a value
 *     type with no read gate of its own. The table is the audited surface: a
 *     row that is stale (type gone) or has no kind also fails.
 *
 * THE FIVE ENTRY CLASSES (each entry also records `target`, the return type, so
 * a field whose type changes under an old entry fails):
 *   self-gated            { resolver: 'path::name', gate: 'sharedGateName' }
 *                         the file defines the resolver and calls or imports the gate.
 *                         File-level evidence (including an unused import) is not
 *                         proof that the resolver calls it or authorizes a request.
 *   child-gated           { test: 'path::exact test title' }
 *                         the file exists and contains the title; the test goes
 *                         red if the gate is removed.
 *   parent-implies-child  { audience, spec: 'cor:xxx:000:00' | resolver: 'path::name' }
 *                         names the parent's audience and the rule or code that
 *                         proves it. An optional gate records syntactic evidence
 *                         and needs a resolver: for `Type.field` a call in that
 *                         field's handler; for a bare name a file-wide call or
 *                         import, or a member read in the resolver or a helper it
 *                         directly uses. None of this proves authorization.
 *   closed-projection     { projection: <target>, why }
 *                         a separate type carrying nothing the child's own read
 *                         would withhold (cor:acl:110:02's third way).
 *   open                  { evidence: names the issue (#N) or evidence required }
 *                         unresolved; never a silent pass.
 *
 * Run (CI: graphql-sdl-parse.yml, same job as check-graphql-sdl.mjs):
 *   pnpm tsx scripts/check-cross-parent-manifest.mjs [--manifest <file>]
 * Exits 0 when complete, 1 otherwise. The helpers are exported so the test can
 * prove the gate FAILS.
 */
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, Kind } from 'graphql';
import ts from 'typescript';

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const MANIFEST_PATH = join(HERE, 'scripts', 'cross-parent-manifest.json');
export const ROOT_TYPES = Object.freeze(['Query', 'Mutation', 'Subscription']);
export const CLASSES = Object.freeze(['self-gated', 'child-gated', 'parent-implies-child', 'closed-projection', 'open']);
const NON_ENTITY_KINDS = Object.freeze(['envelope', 'value']);
const SPEC_CITATION = /^cor:[a-z]{3}:\d{3}(?::\d{2})?$/;

const unwrap = t => (t.kind === Kind.NAMED_TYPE ? t.name.value : unwrap(t.type));

/** Every named type definition in the SDL, by kind of interest. */
function typesOf(sdl) {
  const doc = parse(sdl);
  const objectLike = new Map(); // object / interface type name -> fields
  const targets = new Set(); // names a field may return as an "object"
  const all = new Set();
  for (const def of doc.definitions) {
    const name = def.name?.value;
    if (name) all.add(name);
    if (
      def.kind === Kind.OBJECT_TYPE_DEFINITION ||
      def.kind === Kind.OBJECT_TYPE_EXTENSION ||
      def.kind === Kind.INTERFACE_TYPE_DEFINITION ||
      def.kind === Kind.INTERFACE_TYPE_EXTENSION
    ) {
      objectLike.set(name, [...(objectLike.get(name) ?? []), ...(def.fields ?? [])]);
      targets.add(name);
    } else if (def.kind === Kind.UNION_TYPE_DEFINITION || def.kind === Kind.UNION_TYPE_EXTENSION) {
      targets.add(name); // a union is at least as entity-bearing as the objects it names
    }
  }
  return { objectLike, targets, all };
}

/**
 * The in-scope field set. `nonEntityTypes` is the list of type NAMES excluded
 * as targets; everything else that is an object, interface or union is in.
 */
export function walkCrossParentFields(sdl, nonEntityTypes) {
  const { objectLike, targets } = typesOf(sdl);
  const skip = new Set(nonEntityTypes);
  const out = [];
  for (const [parent, fields] of objectLike) {
    if (ROOT_TYPES.includes(parent)) continue;
    for (const f of fields) {
      const target = unwrap(f.type);
      if (!targets.has(target) || target === parent || skip.has(target)) continue;
      out.push({ coord: `${parent}.${f.name.value}`, parent, field: f.name.value, target });
    }
  }
  return out;
}

const blank = v => typeof v !== 'string' || v.trim() === '';
const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };

/** The compiler this run parses with: the installed `typescript` (package range ^5.6.0). */
const parseSource = (path, text) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
/** Parse once per check: comments and literals cannot masquerade as declarations. */
function sourceOf(full, sources, createSource) {
  if (!sources.has(full)) sources.set(full, createSource(full, readFileSync(full, 'utf8')));
  return sources.get(full);
}
/** Why a source cannot be trusted, or undefined. `parseDiagnostics` is not public API, so its absence refuses. */
function parseFailure(source) {
  if (!Array.isArray(source.parseDiagnostics)) return `TypeScript ${ts.version} parse diagnostics are unavailable`;
  return source.parseDiagnostics.length > 0 ? 'could not be parsed' : undefined;
}

/*
 * RESOLVER DISCOVERY (#6621). Syntax only: a match says where code is written,
 * never that it runs or authorizes anything.
 *
 * A MAP ROOT is an exported variable whose name matches MAP_NAME and whose value
 * is an object literal. A resolver field sits directly in a map root (a flat
 * field map) or under a capitalized type key of one. Nothing deeper counts.
 * A TYPE OBJECT is `Type: {...}` in a map root, or an exported (or export-
 * referenced) top-level declaration named for the type.
 * A bare name may also be a top-level declaration that is exported or referenced
 * from an export, or name a whole map root or type object that holds at least
 * one resolver field.
 *
 * Supported values: a method; an arrow or function expression; a wrapper call;
 * an object with `resolve` or `subscribe`; and a same-file alias, shorthand,
 * property access or spread leading to one of those. An imported name exists,
 * but its body is not here, so it carries no gate evidence. Cycles and literals
 * are not resolvers.
 */
const MAP_NAME = /resolver|queries|mutations|fields/i;
const TYPE_NAME = /^[A-Z]/;
const propertyName = n => n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : undefined;
function unwrapExpression(value) {
  while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value))) value = value.expression;
  return value;
}

const indexes = new WeakMap();
/** The top-level declarations of one file, and which of them an export reaches. */
function indexOfSource(source) {
  if (!indexes.has(source)) indexes.set(source, buildIndex(source));
  return indexes.get(source);
}
function buildIndex(source) {
  const declarations = new Map();
  const imports = new Set();
  const roots = new Set();
  const exported = new Set();
  const mapRoots = [];
  const hasExport = node => node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause && !statement.importClause.isTypeOnly) {
      const { name, namedBindings } = statement.importClause;
      if (name) imports.add(name.text);
      if (namedBindings && ts.isNamedImports(namedBindings)) for (const e of namedBindings.elements) if (!e.isTypeOnly) imports.add(e.name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) imports.add(namedBindings.name.text);
    } else if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      declarations.set(statement.name.text, statement);
      if (hasExport(statement)) roots.add(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        declarations.set(d.name.text, d.initializer);
        if (!hasExport(statement)) continue;
        exported.add(d.name.text);
        if (MAP_NAME.test(d.name.text)) mapRoots.push([d.name.text, d.initializer]);
        if (MAP_NAME.test(d.name.text) || ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) {
          roots.add(d.name.text);
        }
      }
    }
  }
  // Top-level helpers count only if an exported declaration refers to them,
  // directly or through other top-level helpers. This is syntactic reachability,
  // not proof of execution or authorization.
  const reachable = new Set(roots);
  const pending = [...roots];
  while (pending.length) {
    const declaration = declarations.get(pending.pop());
    if (declaration) for (const name of referenced(declaration)) {
      if (declarations.has(name) && !reachable.has(name)) {
        reachable.add(name);
        pending.push(name);
      }
    }
  }
  return { declarations, imports, exported, reachable, mapRoots };
}
/** The identifiers `node` uses as values: not member names, object keys or names being declared. */
function referenced(node, out = new Set()) {
  if (ts.isIdentifier(node)) out.add(node.text);
  ts.forEachChild(node, child => {
    const names = ts.isPropertyAccessExpression(node) || ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node) ||
      ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node) || ts.isFunctionDeclaration(node);
    if (!(names && child === node.name)) referenced(child, out);
  });
  return out;
}

/** The property named `field` in an object, through aliases and spreads; a later one wins. */
function fieldOf(expression, field, index, seen = new Set()) {
  const object = unwrapExpression(expression);
  if (!object || seen.has(object)) return undefined;
  seen.add(object);
  if (ts.isIdentifier(object)) return fieldOf(index.declarations.get(object.text), field, index, seen);
  if (!ts.isObjectLiteralExpression(object)) return undefined;
  for (const prop of [...object.properties].reverse()) {
    if (ts.isSpreadAssignment(prop)) {
      const found = fieldOf(prop.expression, field, index, seen);
      if (found) return found;
    } else if (propertyName(prop.name) === field) return prop;
  }
  return undefined;
}

/**
 * The code behind a resolver value: an array of nodes to read evidence from
 * (empty when it is imported), or null when it is not a resolver.
 */
function handlersOf(node, index, seen = new Set()) {
  if (!node) return null;
  if (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) return [node];
  if (ts.isPropertyAssignment(node)) return handlersOf(node.initializer, index, seen);
  if (ts.isShorthandPropertyAssignment(node)) return handlersOf(node.name, index, seen);
  const value = unwrapExpression(node);
  if (seen.has(value)) return null;
  seen.add(value);
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return [value];
  if (ts.isIdentifier(value)) {
    if (index.declarations.has(value.text)) return handlersOf(index.declarations.get(value.text), index, seen);
    return index.imports.has(value.text) ? [] : null;
  }
  if (ts.isPropertyAccessExpression(value)) {
    const base = unwrapExpression(value.expression);
    if (ts.isIdentifier(base) && index.imports.has(base.text)) return [];
    return handlersOf(fieldOf(base, value.name.text, index), index, seen);
  }
  if (ts.isCallExpression(value)) return wrapperHandlers(value, index, seen);
  if (ts.isObjectLiteralExpression(value)) {
    const members = ['resolve', 'subscribe']
      .map(member => handlersOf(fieldOf(value, member, index), index, new Set(seen)))
      .filter(Boolean);
    return members.length ? members.flat() : null;
  }
  return null;
}

/**
 * A call is a resolver only as a wrapper: some argument, at some level of a
 * curried call, is itself a resolver. Evidence is each wrapper's callee and the
 * wrapped handlers, never the other arguments, which run once at module load.
 */
function wrapperHandlers(call, index, seen) {
  const callees = [];
  const wrapped = [];
  for (let level = call; ts.isCallExpression(level); level = unwrapExpression(level.expression)) {
    callees.push(ts.factory.createCallExpression(level.expression, undefined, []));
    wrapped.push(...level.arguments.map(a => handlersOf(a, index, new Set(seen))).filter(Boolean));
  }
  return wrapped.length ? [...callees.filter(c => !ts.isCallExpression(c.expression)), ...wrapped.flat()] : null;
}

/**
 * The one lookup behind both "is this resolver defined" and "is the gate in it".
 * `name` is `field`, `Type.field`, or the parent type's name. Returns the
 * handler nodes of every match, or null when nothing resolver-like matches.
 */
function findResolver(source, name, coord) {
  const [parent, coordinateField] = coord.split('.');
  const parts = name.split('.');
  if (parts.length > 2 || parts.some(blank)) return null;
  const type = parts.length === 2 ? parts[0] : (name === parent ? parent : null);
  const field = parts.length === 2 ? parts[1] : (type ? coordinateField : name);
  const index = indexOfSource(source);
  const { declarations, exported, reachable, mapRoots } = index;
  const matches = [];
  const add = node => {
    const handlers = node && handlersOf(node, index);
    if (handlers) matches.push(handlers);
  };
  if (type) {
    if (exported.has(type) || reachable.has(type)) add(fieldOf(declarations.get(type), field, index));
    for (const [, root] of mapRoots) {
      const typeProp = fieldOf(root, type, index);
      if (typeProp && ts.isPropertyAssignment(typeProp)) add(fieldOf(typeProp.initializer, field, index));
      else if (typeProp && ts.isShorthandPropertyAssignment(typeProp)) add(fieldOf(typeProp.name, field, index));
    }
  } else {
    if (exported.has(field) || reachable.has(field)) add(declarations.get(field));
    // A pointer may also name a whole map or one type's block: it then stands
    // for every resolver field in it, and needs at least one.
    const addAll = expression => { for (const [, value] of objectEntries(expression, index)) add(value); };
    for (const [rootName, root] of mapRoots) {
      add(fieldOf(root, field, index));
      if (rootName === field) {
        for (const [key, value] of objectEntries(root, index)) {
          if (TYPE_NAME.test(key)) addAll(value);
          else add(value);
        }
      }
      for (const [key, value] of objectEntries(root, index)) {
        if (!TYPE_NAME.test(key)) continue;
        if (key === field) addAll(value);
        add(fieldOf(value, field, index));
      }
    }
  }
  return matches.length ? { handlers: matches.flat(), index } : null;
}
/** The `key: value` entries of an object, through aliases and spreads. */
function objectEntries(expression, index, seen = new Set()) {
  const object = unwrapExpression(expression);
  if (!object || seen.has(object)) return [];
  seen.add(object);
  if (ts.isIdentifier(object)) return objectEntries(index.declarations.get(object.text), index, seen);
  if (!ts.isObjectLiteralExpression(object)) return [];
  return object.properties.flatMap(prop => {
    if (ts.isSpreadAssignment(prop)) return objectEntries(prop.expression, index, seen);
    if (ts.isPropertyAssignment(prop)) return [[propertyName(prop.name), prop.initializer]];
    if (ts.isShorthandPropertyAssignment(prop)) return [[prop.name.text, prop.name]];
    if (ts.isMethodDeclaration(prop)) return [[propertyName(prop.name), prop]];
    return [];
  });
}
/** Is `name` read as a member by the resolver, or by a same-file helper it refers to directly? */
function memberReferenced(resolver, name) {
  const { handlers, index } = resolver;
  const helpers = handlers.flatMap(h => [...referenced(h)])
    .filter(id => index.declarations.has(id))
    .flatMap(id => handlersOf(index.declarations.get(id), index) ?? []);
  const reads = node => (ts.isPropertyAccessExpression(node) && node.name.text === name) || !!ts.forEachChild(node, child => reads(child) || undefined);
  return [...handlers, ...helpers].some(reads);
}
/** A call of `name`, or a value import of it. */
function gateUsed(source, name) {
  let found = false;
  function visit(node) {
    if (found) return;
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const bindings = node.importClause.namedBindings;
      if (node.importClause.name?.text === name) found = true;
      if (bindings && ts.isNamedImports(bindings)) {
        found ||= bindings.elements.some(e => !e.isTypeOnly && (e.propertyName?.text === name || e.name.text === name));
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if ((ts.isIdentifier(callee) && callee.text === name) ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === name)) found = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

/** `path::name`, split at the first separator; undefined when either half is missing. */
function parsePointer(ref) {
  const at = typeof ref === 'string' ? ref.indexOf('::') : -1;
  return at === -1 ? undefined : { file: ref.slice(0, at), name: ref.slice(at + 2) };
}

/**
 * Resolver references name declarations; test references continue to name titles.
 * For a resolver, returns what was found, or undefined after reporting why not.
 */
function checkRef(root, ref, what, coord, problems, sources, createSource) {
  const pointer = parsePointer(ref);
  if (!pointer) {
    problems.push(`${coord}: ${what} must be 'path::name'`);
    return undefined;
  }
  const { file, name } = pointer;
  const full = join(root, file);
  if (blank(name) || !isFile(full)) {
    problems.push(`${coord}: ${what} names ${file}, which does not exist`);
    return undefined;
  }
  if (what !== 'resolver') {
    if (!readFileSync(full, 'utf8').includes(name)) problems.push(`${coord}: ${what} title "${name}" is not in ${file}`);
    return undefined;
  }
  const source = sourceOf(full, sources, createSource);
  const failure = parseFailure(source);
  if (failure) {
    problems.push(`${coord}: resolver source ${file}: ${failure}`);
    return undefined;
  }
  const match = findResolver(source, name, coord);
  if (!match) {
    problems.push(`${coord}: resolver "${name}" is not defined in ${file}`);
    return undefined;
  }
  return { ...match, source, file, name };
}

function checkEntry(coord, entry, found, root, problems, sources, createSource) {
  if (entry === null || typeof entry !== 'object') {
    problems.push(`${coord}: entry has no class (one of ${CLASSES.join(', ')})`);
    return;
  }
  if (blank(entry.target)) problems.push(`${coord}: entry has no recorded target (expected ${found.target})`);
  else if (entry.target !== found.target) {
    problems.push(`${coord}: entry records target ${entry.target} but the schema returns ${found.target}`);
  }
  if (!CLASSES.includes(entry.class)) {
    problems.push(`${coord}: entry has no valid class (one of ${CLASSES.join(', ')})`);
    return;
  }
  switch (entry.class) {
    case 'self-gated': {
      checkRef(root, entry.resolver, 'resolver', coord, problems, sources, createSource);
      if (blank(entry.gate)) {
        problems.push(`${coord}: self-gated needs the shared gate it calls`);
        break;
      }
      // File-level evidence, so it is checked even when the resolver name is wrong.
      const pointer = parsePointer(entry.resolver);
      if (!pointer || !isFile(join(root, pointer.file))) break;
      const source = sourceOf(join(root, pointer.file), sources, createSource);
      if (!parseFailure(source) && !gateUsed(source, entry.gate)) problems.push(`${coord}: gate "${entry.gate}" is not in ${pointer.file}`);
      break;
    }
    case 'child-gated':
      if (blank(entry.test)) problems.push(`${coord}: child-gated needs the runtime test that goes red if the gate is removed (test: 'path::title')`);
      else checkRef(root, entry.test, 'test', coord, problems, sources, createSource);
      break;
    case 'parent-implies-child': {
      if (blank(entry.audience)) problems.push(`${coord}: parent-implies-child needs the parent's audience`);
      let resolver;
      if (blank(entry.spec) && blank(entry.resolver)) {
        problems.push(`${coord}: parent-implies-child needs a spec citation or the resolver that proves it`);
      } else {
        if (!blank(entry.spec) && !SPEC_CITATION.test(entry.spec)) problems.push(`${coord}: spec "${entry.spec}" is not a citation like cor:acl:090:02`);
        if (!blank(entry.resolver)) resolver = checkRef(root, entry.resolver, 'resolver', coord, problems, sources, createSource);
      }
      if ('gate' in entry && blank(entry.gate)) problems.push(`${coord}: gate evidence must be a nonblank name`);
      if (!blank(entry.gate) && blank(entry.resolver)) problems.push(`${coord}: gate evidence "${entry.gate}" needs the resolver it is recorded in`);
      // No resolver found: the gate has nowhere to be, and that is already reported.
      if (!blank(entry.gate) && resolver) {
        // A qualified pointer names one field: the call must be in its handler, so
        // a gate only passed on as a callback is refused (stricter than bare).
        // A bare one keeps file-wide call-or-import; a member read must be in the resolver.
        const used = resolver.name.includes('.')
          ? resolver.handlers.some(h => gateUsed(h, entry.gate))
          : gateUsed(resolver.source, entry.gate) || memberReferenced(resolver, entry.gate);
        if (!used) problems.push(`${coord}: gate evidence "${entry.gate}" is not used in ${resolver.file}${resolver.name.includes('.') ? `::${resolver.name}` : ''}`);
      }
      if (!blank(entry.maskingTest)) checkRef(root, entry.maskingTest, 'maskingTest', coord, problems, sources, createSource);
      break;
    }
    case 'closed-projection':
      if (blank(entry.projection)) problems.push(`${coord}: closed-projection needs the projection type`);
      else if (entry.projection !== found.target) problems.push(`${coord}: projection ${entry.projection} is not the returned type ${found.target}`);
      if (blank(entry.why)) problems.push(`${coord}: closed-projection needs why it carries no withheld field (why)`);
      break;
    case 'open':
      if (blank(entry.evidence)) problems.push(`${coord}: open needs the evidence requirement (evidence)`);
      else if (!/#\d+|issue|private|differential test/i.test(entry.evidence)) {
        problems.push(`${coord}: open evidence must name the issue (#N) or the evidence required`);
      }
      break;
  }
}

/**
 * The whole check. `manifest` is the parsed JSON (or undefined when missing).
 * `root` resolves the paths entries cite.
 */
export function checkManifest({ sdl, manifest, root = HERE, createSource = parseSource }) {
  const problems = [];
  const sources = new Map();
  if (manifest === undefined || manifest === null || typeof manifest !== 'object') {
    problems.push('no manifest: scripts/cross-parent-manifest.json is missing or not an object');
    return { problems, inScope: 0 };
  }
  const nonEntity = manifest.nonEntityTypes ?? {};
  const entries = manifest.entries ?? {};
  const { all } = typesOf(sdl);

  for (const [type, kind] of Object.entries(nonEntity)) {
    if (!all.has(type)) problems.push(`nonEntityTypes: ${type} no longer exists in the schema (stale row)`);
    if (!NON_ENTITY_KINDS.includes(kind)) problems.push(`nonEntityTypes: ${type} must be an envelope or a value type, got "${kind}"`);
  }

  const walked = walkCrossParentFields(sdl, Object.keys(nonEntity));
  const byCoord = new Map(walked.map(f => [f.coord, f]));
  for (const f of walked) {
    if (!(f.coord in entries)) {
      problems.push(`${f.coord}: no manifest entry (returns ${f.target} from ${f.parent}); classify it in scripts/cross-parent-manifest.json`);
    }
  }
  for (const coord of Object.keys(entries)) {
    const found = byCoord.get(coord);
    if (!found) {
      problems.push(`${coord}: manifest entry for a field that is no longer in scope (stale: the field is gone, root, self-typed or returns a non-entity type)`);
      continue;
    }
    checkEntry(coord, entries[coord], found, root, problems, sources, createSource);
  }
  return { problems, inScope: walked.length };
}

async function main(argv) {
  const at = argv.indexOf('--manifest');
  const manifestFile = at === -1 ? MANIFEST_PATH : resolve(argv[at + 1] ?? '');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch {
    manifest = undefined;
  }
  const { typeDefs } = await import('../src/composition/api/graphql/schema/typeDefs.js');
  const { problems, inScope } = checkManifest({ sdl: typeDefs, manifest });
  if (problems.length > 0) {
    for (const p of problems) console.error(`✗ ${p}`);
    console.error(`\n✗ cross-parent manifest: ${problems.length} problem(s) across ${inScope} in-scope field(s).`);
    return 1;
  }
  console.log(`✓ cross-parent manifest complete: ${inScope} in-scope field(s) classified.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)));
}
