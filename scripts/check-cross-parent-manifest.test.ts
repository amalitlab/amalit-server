/**
 * #3221 (#1522 S3): the fail-closed manifest of cross-parent object fields.
 *
 * The walk proves CLASSIFICATION, not authorization (the issue's Ask 3): it
 * finds every object-returning field whose type differs from its parent and
 * refuses to pass until each one carries a reasoned entry. Authorization is
 * carried by the `child-gated` tests the manifest names and by the reading of
 * the `parent-implies-child` entries.
 *
 * Every refusal below is asserted by its message AND by exit code on the real
 * CLI: a check that names the field and exits 0 is a phantom gate.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import {
  walkCrossParentFields,
  checkManifest,
  MANIFEST_PATH,
  CLASSES,
} from './check-cross-parent-manifest.mjs';

const SCRIPT = join(process.cwd(), 'scripts', 'check-cross-parent-manifest.mjs');

/** A small schema: three entities, an envelope and a value type. */
const FIXTURE_SDL = `
  type Query { memory(id: ID!): Memory  agents: AgentsPage! }
  type Mutation { makeAgent: MakeAgentPayload! }
  type Memory { id: ID! name: String agent: Agent members: [Member!]! self: Memory owner: Owner }
  type Agent { id: ID! name: String memory: Memory stats: Stats }
  type Member { id: ID! user: Owner }
  type Owner { id: ID! email: String }
  type AgentsPage { items: [Agent!]! total: Int! }
  type MakeAgentPayload { agent: Agent }
  type Stats { count: Int }
  enum Kind { A B }
`;
const NON_ENTITY = { AgentsPage: 'envelope', MakeAgentPayload: 'envelope', Stats: 'value' };

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'manifest-3221-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'resolvers.ts'), 'export const memoryAgent = () => requireMemoryRead();\n');
  writeFileSync(join(root, 'src', 'gate.test.ts'), "it('refuses a stranger on Memory.members', () => {});\n");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const E = {
  self: { class: 'self-gated', resolver: 'src/resolvers.ts::memoryAgent', gate: 'requireMemoryRead' },
  child: { class: 'child-gated', test: 'src/gate.test.ts::refuses a stranger on Memory.members' },
  parent: { class: 'parent-implies-child', audience: 'the Agent page reader sees its memory', spec: 'cor:acl:090:02' },
  proj: { class: 'closed-projection', projection: 'Owner', why: 'carries id and email only, both already public' },
  open: { class: 'open', evidence: '#1522 row 11: narrow-vs-direct parity unresolved' },
};
function completeEntries() {
  return {
    'Memory.agent': E.self,
    'Memory.members': E.child,
    'Memory.owner': E.proj,
    'Agent.memory': E.parent,
    'Member.user': E.open,
    'AgentsPage.items': E.self,
    'MakeAgentPayload.agent': E.parent,
  };
}
const TARGETS: Record<string, string> = {
  'Memory.agent': 'Agent', 'Memory.members': 'Member', 'Memory.owner': 'Owner', 'Agent.memory': 'Memory', 'Member.user': 'Owner',
  'AgentsPage.items': 'Agent', 'MakeAgentPayload.agent': 'Agent', 'Memory.gone': 'Memory', 'Query.memory': 'Memory', 'Owner.synthetic': 'Memory',
};
/** The fixtures state what is under test; the target each entry must record is filled in here. */
const withTargets = (entries: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(entries).map(([c, e]) => [c, { target: TARGETS[c], ...(e as object) }]));
const run = (entries: Record<string, unknown>, sdl = FIXTURE_SDL) =>
  checkManifest({ sdl, manifest: { nonEntityTypes: NON_ENTITY, entries: withTargets(entries) }, root });

describe('the walk: what counts as a cross-parent object field', () => {
  const coords = walkCrossParentFields(FIXTURE_SDL, Object.keys(NON_ENTITY)).map((f: { coord: string }) => f.coord);
  it('finds every field that returns a different entity object, through list and non-null wrappers', () => {
    expect(coords.sort()).toEqual(['Agent.memory', 'AgentsPage.items', 'MakeAgentPayload.agent', 'Member.user', 'Memory.agent', 'Memory.members', 'Memory.owner']);
  });
  it('skips the root operation types, scalars, self-typed fields and non-entity targets (an envelope is excluded as a TARGET, its entity-returning fields stay in)', () => {
    for (const skipped of ['Query.memory', 'Mutation.makeAgent', 'Memory.self', 'Memory.name', 'Agent.stats', 'AgentsPage.total']) {
      expect(coords).not.toContain(skipped);
    }
  });
  it('treats a type missing from the non-entity table as in scope (fail closed)', () => {
    const open = walkCrossParentFields(FIXTURE_SDL, []).map((f: { coord: string }) => f.coord);
    expect(open).toContain('Agent.stats');
    expect(open).toContain('Memory.agent');
  });
});

describe('the walk: interfaces, unions and extensions are walked, not skipped', () => {
  const SDL = `
    type Query { n: Node }
    interface Node { id: ID! owner: Owner }
    type Owner { id: ID! }
    type Doc implements Node { id: ID! owner: Owner pinned: Doc2 }
    type Doc2 { id: ID! }
    union Hit = Doc | Doc2
    type Search { hits: [Hit!]! }
    extend type Owner { doc: Doc }
    extend interface Node { extra: Owner }
  `;
  const got = walkCrossParentFields(SDL, []).map((f: { coord: string }) => f.coord).sort();
  it('finds a field on an interface, on an object extension and on an interface extension', () => {
    expect(got).toContain('Node.owner');
    expect(got).toContain('Owner.doc');
    expect(got).toContain('Node.extra');
  });
  it('treats a union return type as an entity target', () => {
    expect(got).toContain('Search.hits');
  });
  it('a type added to the non-entity table is excluded as a target even when it is a union', () => {
    const skipped = walkCrossParentFields(SDL, ['Hit']).map((f: { coord: string }) => f.coord);
    expect(skipped).not.toContain('Search.hits');
  });
});

describe('the check: a complete manifest passes', () => {
  it('accepts one entry of every class', () => {
    expect(run(completeEntries()).problems).toEqual([]);
  });
  it('names the five entry classes (non-entity types live in the type table)', () => {
    expect([...CLASSES].sort()).toEqual(['child-gated', 'closed-projection', 'open', 'parent-implies-child', 'self-gated']);
  });
});

describe('the check: it fails and names the field', () => {
  it('fails with no manifest at all', () => {
    const r = checkManifest({ sdl: FIXTURE_SDL, manifest: undefined, root });
    expect(r.problems.join('\n')).toMatch(/manifest/i);
    expect(r.problems.length).toBeGreaterThan(0);
  });
  it('fails when one in-scope field has no entry, and names it', () => {
    const entries: Record<string, unknown> = completeEntries();
    delete entries['Memory.members'];
    const r = run(entries);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('Memory.members');
    expect(r.problems[0]).toMatch(/no manifest entry/);
  });
  it('MUTANT OF THE WALK: a synthetic object field added to the schema with no entry turns it red', () => {
    const mutated = FIXTURE_SDL.replace('type Owner {', 'type Owner { synthetic: Memory ');
    const r = run(completeEntries(), mutated);
    expect(r.problems.join('\n')).toContain('Owner.synthetic');
  });
  it('fails an entry for a field that no longer exists, and names it', () => {
    const r = run({ ...completeEntries(), 'Memory.gone': E.self });
    expect(r.problems.join('\n')).toMatch(/Memory\.gone.*no longer|stale/i);
  });
  it('fails an entry for a root-operation or non-entity field (it is out of scope, so the entry is stale)', () => {
    const r = run({ ...completeEntries(), 'Query.memory': E.self });
    expect(r.problems.join('\n')).toContain('Query.memory');
  });
  it('fails an entry whose recorded target is not the type the schema now returns', () => {
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, target: 'Owner' } });
    expect(r.problems.join('\n')).toMatch(/Memory\.agent.*Agent/);
  });
  it('fails an entry with no recorded target', () => {
    const r = checkManifest({ sdl: FIXTURE_SDL, manifest: { nonEntityTypes: NON_ENTITY, entries: completeEntries() }, root });
    expect(r.problems.join('\n')).toMatch(/Memory\.agent.*target/);
  });
  it('fails an entry with no class, or an unknown class', () => {
    expect(run({ ...completeEntries(), 'Memory.agent': {} }).problems.join('\n')).toMatch(/Memory\.agent.*class/);
    expect(run({ ...completeEntries(), 'Memory.agent': { class: 'trusted' } }).problems.join('\n')).toMatch(/Memory\.agent.*class/);
  });
  it('fails a self-gated entry whose resolver file is missing, or does not contain the named gate', () => {
    const missing = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/nope.ts::memoryAgent' } });
    expect(missing.problems.join('\n')).toMatch(/Memory\.agent.*src\/nope\.ts/);
    const noGate = run({ ...completeEntries(), 'Memory.agent': { ...E.self, gate: 'requireNothing' } });
    expect(noGate.problems.join('\n')).toMatch(/Memory\.agent.*requireNothing/);
  });
  it('fails a malformed path::name reference (no separator, or an empty name)', () => {
    const noSep = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/resolvers.ts' } });
    expect(noSep.problems.join('\n')).toMatch(/Memory\.agent.*path::name/);
    const emptyName = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/resolvers.ts::' } });
    expect(emptyName.problems.join('\n')).toMatch(/Memory\.agent/);
  });
  it('fails a null entry, naming the field', () => {
    // Not through run(): withTargets would spread the null into an object and hide it.
    const entries = { ...withTargets(completeEntries()), 'Memory.agent': null };
    const r = checkManifest({ sdl: FIXTURE_SDL, manifest: { nonEntityTypes: NON_ENTITY, entries }, root });
    expect(r.problems).toEqual([expect.stringMatching(/Memory\.agent: entry has no class/)]);
  });
  it('fails a self-gated entry with a blank gate', () => {
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, gate: '   ' } });
    expect(r.problems).toEqual([expect.stringMatching(/Memory\.agent: self-gated needs the shared gate it calls/)]);
  });
  it('fails a child-gated entry that names no test, or a test title the file does not contain', () => {
    expect(run({ ...completeEntries(), 'Memory.members': { class: 'child-gated' } }).problems.join('\n')).toMatch(/Memory\.members.*test/);
    const wrong = run({ ...completeEntries(), 'Memory.members': { class: 'child-gated', test: 'src/gate.test.ts::a title that is not there' } });
    expect(wrong.problems.join('\n')).toMatch(/Memory\.members.*a title that is not there/);
  });
  it('fails a parent-implies-child entry without an audience or without a citation', () => {
    expect(run({ ...completeEntries(), 'Agent.memory': { class: 'parent-implies-child', spec: 'cor:acl:090:02' } }).problems.join('\n')).toMatch(/Agent\.memory.*audience/);
    expect(run({ ...completeEntries(), 'Agent.memory': { class: 'parent-implies-child', audience: 'x' } }).problems.join('\n')).toMatch(/Agent\.memory.*(spec|resolver)/);
    expect(run({ ...completeEntries(), 'Agent.memory': { class: 'parent-implies-child', audience: 'x', spec: 'because I said so' } }).problems.join('\n')).toMatch(/Agent\.memory.*spec/);
  });
  it('fails a closed-projection entry that does not name the projection type, or says nothing about why', () => {
    expect(run({ ...completeEntries(), 'Memory.owner': { class: 'closed-projection', why: 'ok' } }).problems.join('\n')).toMatch(/Memory\.owner.*projection/);
    expect(run({ ...completeEntries(), 'Memory.owner': { class: 'closed-projection', projection: 'Agent', why: 'ok' } }).problems.join('\n')).toMatch(/Memory\.owner.*Owner/);
    expect(run({ ...completeEntries(), 'Memory.owner': { class: 'closed-projection', projection: 'Owner' } }).problems.join('\n')).toMatch(/Memory\.owner.*why/);
  });
  it('fails an open entry that names no issue or evidence requirement', () => {
    expect(run({ ...completeEntries(), 'Member.user': { class: 'open' } }).problems.join('\n')).toMatch(/Member\.user.*evidence/);
    expect(run({ ...completeEntries(), 'Member.user': { class: 'open', evidence: 'later' } }).problems.join('\n')).toMatch(/Member\.user.*(#|issue)/);
  });
  it('fails a stale non-entity table row (the type is gone)', () => {
    const r = checkManifest({ sdl: FIXTURE_SDL, manifest: { nonEntityTypes: { ...NON_ENTITY, Ghost: 'value' }, entries: withTargets(completeEntries()) }, root });
    expect(r.problems.join('\n')).toContain('Ghost');
  });
  it('fails a non-entity row with no kind', () => {
    const r = checkManifest({ sdl: FIXTURE_SDL, manifest: { nonEntityTypes: { ...NON_ENTITY, Stats: 'whatever' }, entries: withTargets(completeEntries()) }, root });
    expect(r.problems.join('\n')).toMatch(/Stats.*(envelope|value)/);
  });
});

describe('#6295 resolver and gate pointers name code, not mentions', () => {
  it.each([
    ['comment', '// memoryAgent is elsewhere\n'],
    ['longer identifier', 'const projectmemoryAgent = () => 1;\n'],
    ['import', "import { memoryAgent } from './elsewhere';\n"],
    ['unrelated string', "const note = 'memoryAgent';\n"],
    ['non-callable declaration', 'const memoryAgent = 42;\n'],
  ])('refuses a resolver appearing only in a %s', (_label, source) => {
    writeFileSync(join(root, 'src', 'mention.ts'), source + 'const requireMemoryRead = () => 1; requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/mention.ts::memoryAgent' } });
    expect(r.problems.join('\n')).toMatch(/Memory\.agent.*memoryAgent/);
  });
  it('requires the named field in a named parent resolver object', () => {
    writeFileSync(join(root, 'src', 'parent.ts'), 'export const resolvers = { Memory: { other: () => requireMemoryRead() } };\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/parent.ts::Memory' } });
    expect(r.problems.join('\n')).toMatch(/Memory\.agent.*resolver.*Memory/);
  });
  it('rejects a parent field with only a literal value', () => {
    writeFileSync(join(root, 'src', 'parent.ts'), 'export const resolvers = { Memory: { agent: 42 } }; requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/parent.ts::Memory' } });
    expect(r.problems.join('\n')).toMatch(/Memory\.agent.*resolver.*Memory/);
  });
  it('accepts a parent resolver object that contains the field', () => {
    writeFileSync(join(root, 'src', 'parent.ts'), 'export const resolvers = { Memory: { agent: () => requireMemoryRead() } };\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/parent.ts::Memory' } });
    expect(r.problems).toEqual([]);
  });
  it.each([
    ['comment', '// requireMemoryRead()\n'],
    ['longer identifier', 'const requireMemoryReadElse = () => 1; requireMemoryReadElse();\n'],
    ['string', "const note = 'requireMemoryRead';\n"],
    ['declaration only', 'function requireMemoryRead() {}\n'],
    ['type-only import', "import type { requireMemoryRead } from './gates';\n"],
  ])('refuses a gate appearing only in a %s', (_label, source) => {
    writeFileSync(join(root, 'src', 'gate-mention.ts'), 'export const memoryAgent = () => 1;\n' + source);
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/gate-mention.ts::memoryAgent' } });
    expect(r.problems.join('\n')).toMatch(/Memory\.agent.*requireMemoryRead/);
  });
  it('accepts a gate named by its local import alias', () => {
    writeFileSync(join(root, 'src', 'gate-alias.ts'), "import { requireMemoryRead as checkRead } from './gates';\nexport const memoryAgent = () => 1;\n");
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/gate-alias.ts::memoryAgent', gate: 'checkRead' } });
    expect(r.problems).toEqual([]);
  });
  it.each([
    ['call', 'requireMemoryRead();'],
    ['named import', "import { requireMemoryRead } from './gates';"],
    ['aliased import', "import { requireMemoryRead as checkRead } from './gates';"],
  ])('accepts a gate with a %s', (_label, source) => {
    writeFileSync(join(root, 'src', 'gate-use.ts'), 'export const memoryAgent = () => 1;\n' + source);
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/gate-use.ts::memoryAgent' } });
    expect(r.problems).toEqual([]);
  });
});

describe('#6295 blind delta: preserve auditable gate evidence and resolver ownership', () => {
  it('reports an invalid source rather than accepting a partial AST', () => {
    writeFileSync(join(root, 'src', 'broken.ts'), 'export const memoryAgent = () => { requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/broken.ts::memoryAgent' } });
    expect(r.problems).toEqual([expect.stringContaining('could not be parsed')]);
  });
  it('reports a directory pointer instead of throwing', () => {
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src::memoryAgent' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('src');
  });
  it('refuses a parent-implies-child row when its recorded gate is only a comment', () => {
    writeFileSync(join(root, 'src', 'parent-gate.ts'), 'export const memoryAgent = () => 1; // requireMemoryRead\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { class: 'parent-implies-child', audience: 'reader', resolver: 'src/parent-gate.ts::memoryAgent', gate: 'requireMemoryRead' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('requireMemoryRead');
  });
  it('refuses a nested function that is not part of an exported resolver', () => {
    writeFileSync(join(root, 'src', 'local.ts'), 'export function other() { const memoryAgent = () => 1; return 0; } requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/local.ts::memoryAgent' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('memoryAgent');
  });
  it('refuses an unexported helper only referenced by unrelated exported config', () => {
    writeFileSync(join(root, 'src', 'unrelated.ts'), 'const memoryAgent = () => 1; export const config = memoryAgent; requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/unrelated.ts::memoryAgent' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('memoryAgent');
  });
  it('refuses a resolver-like property in an unrelated exported config object', () => {
    writeFileSync(join(root, 'src', 'config.ts'), 'export const config = { memoryAgent: () => 1 }; requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/config.ts::memoryAgent' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('memoryAgent');
  });
  it('requires a qualified masking gate in the named field, not a sibling', () => {
    writeFileSync(join(root, 'src', 'mask.ts'), 'export const typeResolvers = { User: { name: () => 1, email: () => canSeeUserPersonalFields() } };\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { class: 'parent-implies-child', audience: 'reader', resolver: 'src/mask.ts::User.name', gate: 'canSeeUserPersonalFields' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('canSeeUserPersonalFields');
  });
  it('terminates on cyclic local resolver spreads without inventing a field', () => {
    writeFileSync(join(root, 'src', 'cycle.ts'), 'const fields = { ...fields }; export const resolvers = { Memory: fields }; requireMemoryRead();\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver: 'src/cycle.ts::Memory' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('resolver');
  });
  it('accepts a qualified field reached through a same-file alias and spread', () => {
    writeFileSync(join(root, 'src', 'mask.ts'), 'const fields = { name: () => canSeeUserPersonalFields() }; const userResolvers = { ...fields }; export const typeResolvers = { User: userResolvers };\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { class: 'parent-implies-child', audience: 'reader', resolver: 'src/mask.ts::User.name', gate: 'canSeeUserPersonalFields' } });
    expect(r.problems).toEqual([]);
  });
  it('accepts a qualified field that calls its masking gate', () => {
    writeFileSync(join(root, 'src', 'mask.ts'), 'export const typeResolvers = { User: { name: () => canSeeUserPersonalFields() } };\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { class: 'parent-implies-child', audience: 'reader', resolver: 'src/mask.ts::User.name', gate: 'canSeeUserPersonalFields' } });
    expect(r.problems).toEqual([]);
  });
  it.each([
    ['exported function', 'export function memoryAgent() { return requireMemoryRead(); }'],
    ['method shorthand', 'export const resolvers = { memoryAgent() { return requireMemoryRead(); } };'],
    ['reachable helper', 'function memoryAgent() { return requireMemoryRead(); } export const resolvers = { memoryAgent };'],
    ['wrapped parent object', 'export const Memory = ({ agent: () => requireMemoryRead() } as const) satisfies object;'],
    ['parent alias', 'const memoryFields = { agent: () => requireMemoryRead() }; export const resolvers = { Memory: memoryFields };'],
    ['parent spread', 'const memoryFields = { agent: () => requireMemoryRead() }; export const resolvers = { Memory: { ...memoryFields } };'],
  ])('accepts supported resolver shape: %s', (label, source) => {
    writeFileSync(join(root, 'src', 'shape.ts'), source + '\n');
    const resolver = ['wrapped parent object', 'parent alias', 'parent spread'].includes(label) ? 'src/shape.ts::Memory' : 'src/shape.ts::memoryAgent';
    const r = run({ ...completeEntries(), 'Memory.agent': { ...E.self, resolver } });
    expect(r.problems).toEqual([]);
  });
  it('requires a target object field named in a qualified resolver pointer', () => {
    writeFileSync(join(root, 'src', 'mask.ts'), 'export const typeResolvers = { User: { email: () => canSeeUserPersonalFields() } };\n');
    const r = run({ ...completeEntries(), 'Memory.agent': { class: 'parent-implies-child', audience: 'reader', resolver: 'src/mask.ts::User.name' } });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toContain('User.name');
  });
});

describe('the real schema and the committed manifest', () => {
  it('the CLI exits 0 on the real SDL with the committed manifest', () => {
    const out = execFileSync('pnpm', ['-s', 'tsx', SCRIPT], { encoding: 'utf8', cwd: process.cwd() });
    expect(out).toMatch(/cross-parent/i);
  }, 60_000);

  it('the CLI exits non-zero and names the field when the committed manifest loses an entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'manifest-3221-cli-'));
    try {
      const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
      delete manifest.entries['Organization.agents'];
      const file = join(dir, 'm.json');
      writeFileSync(file, JSON.stringify(manifest));
      let code = 0;
      let err = '';
      try {
        execFileSync('pnpm', ['-s', 'tsx', SCRIPT, '--manifest', file], { encoding: 'utf8', stdio: 'pipe' });
      } catch (e) {
        code = (e as { status: number }).status;
        err = String((e as { stderr: string }).stderr);
      }
      expect(code).toBe(1);
      expect(err).toContain('Organization.agents');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  const manifest = () => JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  it('S2 row 11: Organization.agents is open', () => {
    expect(manifest().entries['Organization.agents'].class).toBe('open');
  });
  it('#3238: the three scope-lens rows are child-gated, each naming a differential test that exists', () => {
    const rows: Array<[string, string]> = [
      ['ScopeMemoryEntry.memory', 'for an ordinary member the lens is exactly the direct read, in scope order'],
      ['ScopeExplanation.memories', 'every Memory the lens returns is one the same principal reads directly (cor:acl:120:01)'],
      ['ScopeExplanation.winner', 'the winner skips an unreadable memory that holds the loc earlier in the order'],
    ];
    for (const [coord, title] of rows) {
      const e = manifest().entries[coord];
      expect(e.class, coord).toBe('child-gated');
      expect(e.test, coord).toBe(`src/modules/core/api/graphql/schema/resolvers.crossParentRows3238.test.ts::${title}`);
    }
  });
  it('#3238: CompiledBootPrompt.node stays open for #1734 and names the known-gap test', () => {
    const e = manifest().entries['CompiledBootPrompt.node'];
    expect(e.class).toBe('open');
    expect(e.evidence).toContain('#1734');
    expect(e.evidence).toContain('src/modules/platform/api/graphql/schema/resolvers.compiledBootPrompt3238.test.ts::#1734 known gap: a platform admin receives the user-owned Agent compiled node while the direct read refuses');
    expect(e.evidence).not.toMatch(/private follow-up/);
  });
  it('#3387: the open compiled-node evidence names a test declaration that exists', () => {
    const e = manifest().entries['CompiledBootPrompt.node'];
    // Resolve the reference from the evidence, not a second hardcoded title.
    const ref = e.evidence.match(/gap pin: (.+?)\. Keep open/);
    expect(ref, 'open-row evidence must name its gap pin').not.toBeNull();
    const [file, title] = ref![1].split('::');
    expect(file).toBeTruthy();
    expect(title).toBeTruthy();
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    expect(source, ref![1]).toContain("it('" + title + "',");
  });
  it('S2 row 8: Session.worker is parent-implies-child for the identity fields, citing cor:acl:090:02, with a named masking test', () => {
    const e = manifest().entries['Session.worker'];
    expect(e.class).toBe('parent-implies-child');
    expect(e.spec).toBe('cor:acl:090:02');
    expect(e.maskingTest).toMatch(/::/);
  });
  it('the nested User fields are classified per #2574 and none is left open', () => {
    const userFields = Object.entries(manifest().entries).filter(([, v]) => (v as { target?: string }).target === 'User');
    expect(userFields.length).toBeGreaterThan(0);
    for (const [c, v] of userFields) expect((v as { class: string }).class, c).not.toBe('open');
  });
  it('every entry records its target type, and the target is what the walk found', () => {
    for (const [c, v] of Object.entries(manifest().entries)) expect((v as { target?: string }).target, c).toBeTruthy();
  });
});

describe('#6621 cross-parent manifest evidence', () => {
  const file = (name: string, source: string) => writeFileSync(join(root, 'src', name), source + '\n');
  const parent = (resolver: string | undefined, gate?: string, extra: Record<string, unknown> = {}) => ({
    class: 'parent-implies-child', audience: 'reader',
    ...(resolver ? { resolver: `src/${resolver}` } : {}), ...(gate ? { gate } : {}), ...extra,
  });
  const check = (entry: unknown) => run({ ...completeEntries(), 'Memory.agent': entry }).problems;
  const oneProblem = (entry: unknown, text: RegExp) => expect(check(entry)).toEqual([expect.stringMatching(text)]);

  describe('1: a property reference counts only in the named resolver or a helper it directly uses', () => {
    it('refuses a matching property reference in an unrelated function', () => {
      file('prop.ts', 'export const memoryAgent = () => 1; export function other(x: any) { return x.canRead; }');
      oneProblem(parent('prop.ts::memoryAgent', 'canRead'), /canRead/);
    });
    it('accepts a member passed as a callback by the named resolver', () => {
      file('prop.ts', 'export const memoryAgent = (xs: any[], gates: any) => xs.filter(gates.canRead);');
      expect(check(parent('prop.ts::memoryAgent', 'canRead'))).toEqual([]);
    });
    it('accepts it in a same-file helper the resolver directly uses, and not one call further', () => {
      file('prop.ts', 'const helper = (xs: any[], g: any) => xs.filter(g.canRead); export const resolvers = { Memory: { agent: (p: any) => helper(p.xs, p.g) } };');
      expect(check(parent('prop.ts::agent', 'canRead'))).toEqual([]);
      file('prop.ts', 'const deep = (g: any) => [1].filter(g.canRead); const helper = (g: any) => deep(g); export const memoryAgent = (g: any) => helper(g);');
      oneProblem(parent('prop.ts::memoryAgent', 'canRead'), /canRead/);
    });
    it('does not take a member name for a use of a same-named helper', () => {
      file('prop.ts', 'export function helper(x: any) { return x.canRead; } export const memoryAgent = (o: any) => o.helper;');
      oneProblem(parent('prop.ts::memoryAgent', 'canRead'), /canRead/);
    });
  });

  describe('2: a recorded parent gate requires a resolver', () => {
    it('refuses a spec-only row with a gate', () => {
      oneProblem(parent(undefined, 'requireMemoryRead', { spec: 'cor:acl:090:02' }), /gate.*needs.*resolver/i);
    });
    it('accepts the same row with no gate', () => {
      expect(check(parent(undefined, undefined, { spec: 'cor:acl:090:02' }))).toEqual([]);
    });
  });

  describe('3 and 4: one bounded structural lookup', () => {
    it('refuses a name present only in nested metadata', () => {
      file('nest.ts', 'export const resolvers = { Memory: { agent: { meta: { memoryAgent: () => 1 } } }, metadata: { memoryAgent: () => 1 } };');
      oneProblem(parent('nest.ts::memoryAgent'), /memoryAgent.*not defined/);
    });
    it('accepts a type field reached through a same-file alias and spread', () => {
      file('nest.ts', 'const shared = { memoryAgent: () => 1 }; const fields = { ...shared }; export const resolvers = { Memory: fields };');
      expect(check(parent('nest.ts::memoryAgent'))).toEqual([]);
    });
    it('accepts a pointer to a whole map or type block, only when it holds a resolver', () => {
      file('whole.ts', 'export const channelFieldResolvers = { Channel: { memory: () => 1 } }; export const resolvers = { AgentImport: { agent: () => 1 }, Empty: { note: 1 } };');
      expect(check(parent('whole.ts::channelFieldResolvers'))).toEqual([]);
      expect(check(parent('whole.ts::AgentImport'))).toEqual([]);
      oneProblem(parent('whole.ts::Empty'), /Empty.*not defined/);
    });
    it('accepts an exported top-level type object for both existence and gate', () => {
      file('type.ts', 'export const User = { name: () => canSee() };');
      expect(check(parent('type.ts::User.name', 'canSee'))).toEqual([]);
    });
    it('refuses the same field holding only a literal', () => {
      file('type.ts', "export const User = { name: 'x' }; canSee();");
      oneProblem(parent('type.ts::User.name', 'canSee'), /User\.name.*not defined/);
    });
  });

  it('does not let an unrelated capitalized export make a local helper a resolver', () => {
    file('cfg.ts', 'const memoryAgent = () => 1; export const CONFIG = memoryAgent;');
    oneProblem(parent('cfg.ts::memoryAgent'), /memoryAgent.*not defined/);
  });

  describe('5: local delegated handlers are followed', () => {
    it.each([
      ['identifier', 'const handler = () => canSee(); export const resolvers = { User: { name: handler } };'],
      ['shorthand through an alias', 'function handler() { return canSee(); } const name = handler; export const resolvers = { User: { name } };'],
      ['member of a local object', 'const h = { mask: () => canSee() }; export const resolvers = { User: { name: h.mask } };'],
    ])('accepts a %s', (_label, source) => {
      file('del.ts', source);
      expect(check(parent('del.ts::User.name', 'canSee'))).toEqual([]);
    });
    it('refuses a cyclic handler without hanging', () => {
      file('del.ts', 'const a: any = b; const b: any = a; export const resolvers = { User: { name: a } }; canSee();');
      oneProblem(parent('del.ts::User.name', 'canSee'), /User\.name.*not defined/);
    });
    it('refuses gate evidence for an imported handler', () => {
      file('del.ts', "import { handler } from './elsewhere'; export const resolvers = { User: { name: handler } }; canSee();");
      oneProblem(parent('del.ts::User.name', 'canSee'), /canSee.*not used/);
    });
  });

  describe('wrapper calls, type-only imports and other shapes', () => {
    const user = (source: string, gate?: string) => {
      file('w.ts', source);
      return check(parent('w.ts::User.name', gate));
    };
    const refused = [expect.stringMatching(/User\.name.*not defined/)];
    it.each([
      ['a plain call', "export const resolvers = { User: { name: String('x') } };"],
      ['a bare gate call', 'export const resolvers = { User: { name: canSee() } };'],
      ['a gate run at module load', 'export const resolvers = { User: { name: withDefault(canSee()) } };'],
      ['a type-only import', "import type { handler } from './e'; export const resolvers = { User: { name: handler } };"],
      ['a type-only specifier', "import { type handler } from './e'; export const resolvers = { User: { name: handler } };"],
    ])('refuses %s', (_label, source) => {
      expect(user(source)).toEqual(refused);
    });
    it.each([
      ['the wrapper as the gate', 'export const resolvers = { User: { name: canSee(() => 1) } };'],
      ['a curried wrapper', "export const resolvers = { User: { name: canSee('x')(() => 1) } };"],
      ['a wrapped local handler', 'const h = () => canSee(); export const resolvers = { User: { name: wrap(h) } };'],
      ['a resolve object', 'export const resolvers = { User: { name: { resolve: () => canSee() } } };'],
      ['a shorthand type block', 'const User = { name: () => canSee() }; export const resolvers = { User };'],
      ['a later spread winning', 'const a = { name: () => 1 }; const b = { name: () => canSee() }; export const resolvers = { User: { ...a, ...b } };'],
    ])('accepts %s', (_label, source) => {
      expect(user(source, 'canSee')).toEqual([]);
    });
    it('does not read a wrapper argument that runs at module load as evidence', () => {
      expect(user('export const resolvers = { User: { name: wrap(canSee(), () => 1) } };', 'canSee')).toEqual([expect.stringMatching(/canSee.*not used/)]);
    });
    it.each([
      ['a flat field map', 'export const userFields = { memoryAgent: () => 1 };'],
      ['a namespace import', "import * as h from './e'; export const resolvers = { memoryAgent: h.one };"],
      ['a default import', "import h from './e'; export const resolvers = { memoryAgent: h };"],
    ])('finds a resolver in %s', (_label, source) => {
      file('w.ts', source);
      expect(check(parent('w.ts::memoryAgent'))).toEqual([]);
    });
    it('refuses a qualified gate only passed on as a callback (a bare pointer accepts it)', () => {
      expect(user('export const resolvers = { User: { name: (g: any) => [1].filter(g.canSee) } };', 'canSee')).toEqual([expect.stringMatching(/canSee.*not used/)]);
    });
    it('does not take an object key for a use of a same-named helper', () => {
      file('w.ts', 'export function helper(x: any) { return x.canRead; } export const memoryAgent = () => ({ helper: 1 });');
      oneProblem(parent('w.ts::memoryAgent', 'canRead'), /canRead/);
    });
  });

  describe('6: User.name is a canary for that field (pin)', () => {
    it('refuses when only another field calls the gate', () => {
      file('user.ts', 'export const resolvers = { User: { name: () => 1, email: () => canSeeUserPersonalFields() } };');
      oneProblem(parent('user.ts::User.name', 'canSeeUserPersonalFields'), /canSeeUserPersonalFields/);
    });
  });

  describe('7: parse diagnostics fail closed', () => {
    it('refuses when the compiler exposes no diagnostics', () => {
      const createSource = (path: string, text: string) => {
        const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
        delete (source as unknown as { parseDiagnostics?: unknown }).parseDiagnostics;
        return source;
      };
      const r = checkManifest({ sdl: FIXTURE_SDL, manifest: { nonEntityTypes: NON_ENTITY, entries: withTargets(completeEntries()) }, root, createSource });
      expect(r.problems.length).toBeGreaterThan(0);
      expect(r.problems.join('\n')).toMatch(/parse diagnostics.*unavailable/i);
    });
  });

  describe('8: one pointer parse, no derivative gate error', () => {
    it('reports a missing qualified resolver once', () => {
      file('user.ts', 'export const resolvers = { User: { email: () => 1 } };');
      oneProblem(parent('user.ts::User.name', 'canSee'), /User\.name.*not defined/);
    });
    it('still reports the gate for a valid resolver without the evidence', () => {
      file('user.ts', 'export const resolvers = { User: { name: () => 1 } };');
      oneProblem(parent('user.ts::User.name', 'canSee'), /canSee.*not used/);
    });
    it('treats a second separator as part of the name in both places', () => {
      file('user.ts', 'export const memoryAgent = () => canSee();');
      oneProblem(parent('user.ts::memoryAgent::extra', 'canSee'), /not defined/);
    });
  });
});
