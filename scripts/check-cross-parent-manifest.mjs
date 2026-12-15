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
 *                         proves it. An optional gate records syntactic evidence;
 *                         file-wide imports/calls do not prove authorization.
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

/** Parse once per check: comments and literals cannot masquerade as declarations. */
function sourceOf(full, sources) {
  if (!sources.has(full)) sources.set(full, ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true));
  return sources.get(full);
}
const propertyName = n => n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : undefined;
function isResolverLikeValue(node) {
  while (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isObjectLiteralExpression(node) ||
    ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isCallExpression(node);
}
// A bare name can be a top-level function or a resolver-map property. A
// parent/qualified name must also contain the named field. Scan exported
// resolver maps structurally, never arbitrary objects or function-local code.
function resolverDefined(source, name, coord) {
  const [parent, coordinateField] = coord.split('.');
  const qualified = name.split('.');
  if (qualified.length > 2 || qualified.some(blank)) return false;
  const objectName = qualified.length === 2 ? qualified[0] : (name === parent ? parent : null);
  const field = qualified.length === 2 ? qualified[1] : coordinateField;
  const declarations = new Map();
  const exported = new Set();
  const roots = new Set();
  const maps = [];
  const hasExport = node => node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
  const unwrapExpression = value => {
    while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value))) value = value.expression;
    return value;
  };
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
      declarations.set(statement.name.text, statement);
      if (hasExport(statement)) { exported.add(statement.name.text); roots.add(statement.name.text); }
    } else if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        declarations.set(d.name.text, d.initializer);
        if (hasExport(statement)) {
          exported.add(d.name.text);
          if (/resolver|queries|mutations|fields/i.test(d.name.text)) {
            maps.push(d.initializer);
            roots.add(d.name.text);
          } else if (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) {
            roots.add(d.name.text);
          }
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
    if (!declaration) continue;
    function references(node) {
      if (ts.isIdentifier(node) && declarations.has(node.text) && !reachable.has(node.text)) {
        reachable.add(node.text);
        pending.push(node.text);
      }
      ts.forEachChild(node, references);
    }
    references(declaration);
  }
  const fieldProperty = prop => ts.isMethodDeclaration(prop) ||
    (ts.isPropertyAssignment(prop) && isResolverLikeValue(prop.initializer)) || ts.isShorthandPropertyAssignment(prop);
  function objectHasField(expression, seen = new Set()) {
    const object = unwrapExpression(expression);
    if (!object || seen.has(object)) return false;
    seen.add(object);
    if (ts.isIdentifier(object)) {
      const local = declarations.get(object.text);
      return !!local && reachable.has(object.text) && objectHasField(local, seen);
    }
    if (!ts.isObjectLiteralExpression(object)) return false;
    return object.properties.some(p => (propertyName(p.name) === field && fieldProperty(p)) ||
      (ts.isSpreadAssignment(p) && objectHasField(p.expression, seen)));
  }
  const declaration = declarations.get(name);
  if (!objectName && (exported.has(name) || reachable.has(name)) && declaration && (ts.isFunctionDeclaration(declaration) || isResolverLikeValue(declaration))) return true;
  const objectDeclaration = objectName && declarations.get(objectName);
  if (objectName && (exported.has(objectName) || reachable.has(objectName)) && objectDeclaration && objectHasField(objectDeclaration)) return true;
  const seenMaps = new Set();
  function searchMap(expression) {
    const object = unwrapExpression(expression);
    if (!object || !ts.isObjectLiteralExpression(object) || seenMaps.has(object)) return false;
    seenMaps.add(object);
    for (const prop of object.properties) {
      const propName = propertyName(prop.name);
      if (objectName && propName === objectName && ts.isPropertyAssignment(prop) && objectHasField(prop.initializer)) return true;
      if (!objectName && propName === name && fieldProperty(prop)) return true;
      if (ts.isPropertyAssignment(prop) && searchMap(prop.initializer)) return true;
      if (ts.isSpreadAssignment(prop) && ts.isIdentifier(prop.expression) && reachable.has(prop.expression.text)) {
        const spread = declarations.get(prop.expression.text);
        if (spread && searchMap(spread)) return true;
      }
    }
    return false;
  }
  return maps.some(searchMap);
}
function gateUsed(source, name, allowPropertyReference = false) {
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
    if (allowPropertyReference && ts.isPropertyAccessExpression(node) && node.name.text === name) found = true;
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

// Qualified pointers identify one field of a type resolver. For these, gate
// evidence must be present in that field, not just elsewhere in the file.
function qualifiedField(source, name) {
  const [type, field, extra] = name.split('.');
  if (!type || !field || extra) return undefined;
  const declarations = new Map();
  const maps = [];
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isExport = statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    for (const d of statement.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      declarations.set(d.name.text, d.initializer);
      if (isExport && /resolver|queries|mutations|fields/i.test(d.name.text)) maps.push(d.initializer);
    }
  }
  function unwrap(expression) {
    while (expression && (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isParenthesizedExpression(expression))) expression = expression.expression;
    return expression;
  }
  function findField(expression, seen) {
    const object = unwrap(expression);
    if (!object || seen.has(object)) return undefined;
    seen.add(object);
    if (ts.isIdentifier(object)) return findField(declarations.get(object.text), seen);
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    for (const prop of object.properties) {
      if (propertyName(prop.name) === field) return prop;
      if (ts.isSpreadAssignment(prop)) {
        const found = findField(prop.expression, seen);
        if (found) return found;
      }
    }
    return undefined;
  }
  const seenMaps = new Set();
  function visit(expression) {
    const object = unwrap(expression);
    if (!object || seenMaps.has(object)) return undefined;
    seenMaps.add(object);
    if (ts.isIdentifier(object)) return visit(declarations.get(object.text));
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    for (const prop of object.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const found = visit(prop.expression);
        if (found) return found;
      } else if (ts.isPropertyAssignment(prop)) {
        if (propertyName(prop.name) === type) {
          const found = findField(prop.initializer, new Set());
          if (found) return found;
        }
        const nested = visit(prop.initializer);
        if (nested) return nested;
      }
    }
    return undefined;
  }
  for (const map of maps) {
    const found = visit(map);
    if (found) return found;
  }
  return undefined;
}

/** Resolver references name declarations; test references continue to name titles. */
function checkRef(root, ref, what, coord, problems, sources) {
  if (blank(ref) || !ref.includes('::')) {
    problems.push(`${coord}: ${what} must be 'path::name'`);
    return;
  }
  const at = ref.indexOf('::');
  const file = ref.slice(0, at);
  const name = ref.slice(at + 2);
  const full = join(root, file);
  if (blank(name) || !isFile(full)) {
    problems.push(`${coord}: ${what} names ${file}, which does not exist`);
    return;
  }
  if (what === 'resolver' && sourceOf(full, sources).parseDiagnostics.length > 0) {
    problems.push(`${coord}: resolver source ${file} could not be parsed`);
  } else if (what === 'resolver' && !resolverDefined(sourceOf(full, sources), name, coord)) {
    problems.push(`${coord}: resolver "${name}" is not defined in ${file}`);
  } else if (what !== 'resolver' && !readFileSync(full, 'utf8').includes(name)) {
    problems.push(`${coord}: ${what} title "${name}" is not in ${file}`);
  }
}

function checkEntry(coord, entry, found, root, problems, sources) {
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
    case 'self-gated':
      checkRef(root, entry.resolver, 'resolver', coord, problems, sources);
      if (blank(entry.gate)) problems.push(`${coord}: self-gated needs the shared gate it calls`);
      else if (!blank(entry.resolver) && entry.resolver.includes('::')) {
        const full = join(root, entry.resolver.slice(0, entry.resolver.indexOf('::')));
        if (isFile(full) && sourceOf(full, sources).parseDiagnostics.length === 0 && !gateUsed(sourceOf(full, sources), entry.gate)) {
          problems.push(`${coord}: gate "${entry.gate}" is not in ${entry.resolver.slice(0, entry.resolver.indexOf('::'))}`);
        }
      }
      break;
    case 'child-gated':
      if (blank(entry.test)) problems.push(`${coord}: child-gated needs the runtime test that goes red if the gate is removed (test: 'path::title')`);
      else checkRef(root, entry.test, 'test', coord, problems, sources);
      break;
    case 'parent-implies-child':
      if (blank(entry.audience)) problems.push(`${coord}: parent-implies-child needs the parent's audience`);
      if (blank(entry.spec) && blank(entry.resolver)) {
        problems.push(`${coord}: parent-implies-child needs a spec citation or the resolver that proves it`);
      } else {
        if (!blank(entry.spec) && !SPEC_CITATION.test(entry.spec)) problems.push(`${coord}: spec "${entry.spec}" is not a citation like cor:acl:090:02`);
        if (!blank(entry.resolver)) checkRef(root, entry.resolver, 'resolver', coord, problems, sources);
      }
      if ('gate' in entry && blank(entry.gate)) problems.push(`${coord}: gate evidence must be a nonblank name`);
      if (!blank(entry.gate) && !blank(entry.resolver) && entry.resolver.includes('::')) {
        const [file, name] = entry.resolver.split('::');
        const full = join(root, file);
        if (isFile(full)) {
          const source = sourceOf(full, sources);
          const target = name.includes('.') ? qualifiedField(source, name) : source;
          if (source.parseDiagnostics.length === 0 && (!target || !gateUsed(target, entry.gate, !name.includes('.')))) {
            problems.push(`${coord}: gate evidence "${entry.gate}" is not used in ${file}${name.includes('.') ? `::${name}` : ''}`);
          }
        }
      }
      if (!blank(entry.maskingTest)) checkRef(root, entry.maskingTest, 'maskingTest', coord, problems, sources);
      break;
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
export function checkManifest({ sdl, manifest, root = HERE }) {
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
    checkEntry(coord, entries[coord], found, root, problems, sources);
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
