/**
 * hadron-server#9440: the guard's test. The analysis, its rules and its blind spots are in `clientUrnRawRead9440.ts`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { clientSourceCount, rawClientUrnReads, type RawRead } from './clientUrnRawRead9440.js';

const SRC = join(__dirname, '..', '..');

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((f) => f.split(sep).join('/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('generated/') && !/(^|\/)test\//.test(f));

const show = (hits: RawRead[]) => hits.map((h) => `${h.file}:${h.line} [${h.kind}] ${h.text}`);
/** #10042 F6: the parsers, imported from the modules that define them (paths from `modules/core/api/graphql/schema/`). */
const URN_IMPORT = "import { parseUrnInput, splitNodeUrn } from '../../../../../shared/lib/urn.js';\n"
  + "import { splitWholeNodeUrn } from '../../../lib/splitNodeUrnTolerant.js';\n";

describe('#9440 a client URN is read only through a urn.ts parser', () => {
  it('no source file reads a client value raw (the allowlist is empty)', () => {
    const hits = files.flatMap((f) => rawClientUrnReads(f, readFileSync(join(SRC, f), 'utf8')));
    expect(show(hits)).toEqual([]);
  }, 120_000); // parses ~1,600 source files: ~1.5 s alone, far more on a loaded CI shard

  it('the guard reads the right tree: it sees the doors and the resolvers it is about', () => {
    expect(files).toContain('modules/auth/auth/user-app-resolution.ts');
    expect(files.filter((f) => /api\/graphql\/schema\/resolvers\./.test(f)).length).toBeGreaterThan(20);
    expect(files.filter((f) => /\/mcp\//.test(f)).length).toBeGreaterThan(10);
    expect(files.filter((f) => /lib\/entityRef\//.test(f)).length).toBeGreaterThan(5);
  });

  describe('red: a mutant that reads a client URN raw', () => {
    const resolver = (body: string) => `const Query = { memory: async (_p: unknown, args: { urn: string }, ctx: unknown) => { ${body} } };`;
    const tool = (body: string) => `server.tool('x', 'd', {}, async ({ urn }: { urn: string }) => { ${body} });`;
    it.each([
      ['a resolver with where: { urn: input }', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { urn: args.urn } });'), 'where'],
      ['a resolver calling normalizeUrnForLookup(input) on a raw argument', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return normalizeUrnForLookup(args.urn);'), 'reader'],
      ['a resolver calling legacyMemoryUrnToCanonical on a raw argument', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return legacyMemoryUrnToCanonical(args.urn);'), 'reader'],
      ['a resolver calling parseFor on a raw argument', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver("return parseFor('memory', args.urn);"), 'reader'],
      ['a destructured argument', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { memory: async (_p: unknown, { urn }: { urn: string }) => db.memory.findFirst({ where: { legacyUrn: urn } }) };', 'where'],
      ['a shorthand where key', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { memory: async (_p: unknown, { urn }: { urn: string }) => db.memory.findFirst({ where: { urn } }) };', 'where'],
      ['a trimmed copy', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const u = args.urn.trim().toLowerCase(); return db.memory.findFirst({ where: { urn: u } });'), 'where'],
      ['a template', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { urn: `${args.urn}` } });'), 'where'],
      ['a nested relation filter', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.node.findFirst({ where: { memory: { urn: args.urn } } });'), 'where'],
      ['an operator and an OR', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findMany({ where: { OR: [{ urn: { in: [args.urn] } }, { deletedAt: null }] } });'), 'where'],
      ['a where built in a local', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const where = { urn: args.urn }; return db.memory.findFirst({ where });'), 'where'],
      ['an array callback', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { urns: string[] }) => args.urns.map((u) => db.memory.findFirst({ where: { urn: u } })) };', 'where'],
      ['a loop', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { urns: string[] }) => { for (const u of args.urns) await db.memory.findFirst({ where: { urn: u } }); } };', 'where'],
      ['an MCP tool handler', 'modules/core/mcp/x.ts', tool('return db.memory.findFirst({ where: { urn } });'), 'where'],
      ['an MCP tool calling a reader', 'modules/core/mcp/x.ts', tool('return normalizeUrnForLookup(urn);'), 'reader'],
      ['a door helper (resolveAppIdentifier)', 'modules/auth/auth/user-app-resolution.ts',
        'export async function resolveAppIdentifier(input: string, db: Db) { return db.app.findFirst({ where: { urn: input.trim() } }); }', 'where'],
      ['an entityRef resolver', 'modules/core/lib/entityRef/zRef.ts',
        'export async function resolveZ(ref: string, db: Db) { return db.z.findFirst({ where: { urn: normalizeUrnForLookup(ref) } }); }', 'reader'],
      ['a computed key fed by a client value (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver("const col = args.urn.startsWith('l') ? 'legacyUrn' : 'urn'; return db.memory.findFirst({ where: { [col]: args.urn } });"), 'fail-closed'],
      ['a spread of a client value (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { ...args } });'), 'fail-closed'],
      // #9440 SECURITY F1 / BLIND P2-2: a where the guard cannot read, fed by a client value, fails closed.
      ['where: args.where (a property of the client value, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: args.where });'), 'fail-closed'],
      ['an AND over a const array of a client filter', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const parts = [{ urn: args.urn }]; return db.memory.findMany({ where: { AND: parts } });'), 'where'],
      ['an OR fed by an unreadable client value (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findMany({ where: { OR: args.any } });'), 'fail-closed'],
      ['a conditional with an undefined branch', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.urn ? { urn: args.urn } : undefined; return db.memory.findFirst({ where: w });'), 'where'],
      // SECURITY F2: string methods that keep the text.
      ['join over client values', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver("return db.memory.findFirst({ where: { urn: [args.urn, 'x'].join(':') } });"), 'where'],
      ['toLocaleLowerCase', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { urn: args.urn.toLocaleLowerCase() } });'), 'where'],
      // BLIND P2-3: a wrapped resolver is a source.
      // QA (Cedric): a file with no URN text is still read, so the fail-closed rule fires on it.
      ['where: args.where in a file with no urn text (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { things: async (_p: unknown, args: { where: unknown }) => db.thing.findMany({ where: args.where }) };', 'fail-closed'],
      // Riana's ruling on F2: a call with a client value as argument or receiver is tainted unless the callee is a parser.
      ['a helper that takes the client value', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { urn: anyHelper(args.urn) } });'), 'where'],
      ['a helper on a receiver that is the client value', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { urn: args.urn.anyMethod() } });'), 'where'],
      ['a name composed with a client value', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver("return db.memory.findFirst({ where: { urn: `${org.urn}:${slugFrom(args.urn)}` } });"), 'where'],
      ['a where that gets its urn key afterwards', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w: Record<string, unknown> = {}; w.urn = args.urn; return db.memory.findFirst({ where: w });'), 'where'],
      ['a let where', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('let w = { urn: args.urn }; return db.memory.findFirst({ where: w });'), 'where'],
      ['a computed key fed by a trimmed client value (Logan P2-1)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver("const col = 'urn'; return db.memory.findFirst({ where: { [col]: args.urn.trim() } });"), 'fail-closed'],
      ['a computed key fed by a helper of a client value (Logan P2-1)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver("const col = 'urn'; return db.memory.findFirst({ where: { [col]: anyHelper(args.urn) } });"), 'fail-closed'],
      ['a wrapped resolver whose second parameter is destructured (Logan P2-3)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { memory: withAuth(async (_p: unknown, { urn }: { urn: string }) => db.memory.findFirst({ where: { urn } })) };', 'where'],
      ['a wrapped resolver with two parameters', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { memory: withAuth(async (_p: unknown, args: { urn: string }) => db.memory.findFirst({ where: { urn: args.urn } })) };', 'where'],
      ['a wrapped resolver (withAuth)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { memory: withAuth(async (_p: unknown, args: { urn: string }, ctx: unknown) => db.memory.findFirst({ where: { urn: args.urn } })) };', 'where'],
      // #9971: blind spots closed. Each row is red on the guard as it stood and green only when the guard reads the shape.
      ['an OR built by a map over the client values (an expression callback)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { OR: args.urns.map((u) => ({ urn: u })) } }) };', 'where'],
      ['an OR built by a map over the client values (a block callback)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { OR: args.urns.map((u) => { return { legacyUrn: u.trim() }; }) } }) };', 'where'],
      ['a client value pushed into a local array', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const us: string[] = []; us.push(args.urn); return db.memory.findMany({ where: { urn: { in: us } } });'), 'where'],
      ['a client value added to a Set and spread', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const s = new Set<string>(); s.add(args.urn); return db.memory.findMany({ where: { urn: { in: [...s] } } });'), 'where'],
      ['a new String of a client value', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: { urn: new String(args.urn) as string } });'), 'where'],
      ['a new Set of client values', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { urn: { in: [...new Set(args.urns)] } } }) };', 'where'],
      // #9971 (BLIND P2-2): the client's own `where` by a const alias or a destructured name, as the filter of a Prisma delegate call.
      ['a const alias of args.where as the filter of a delegate call (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findFirst({ where: w });'), 'fail-closed'],
      ['a name destructured from args as the shorthand filter of a delegate call (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { where: unknown }) => { const { where } = args; return db.memory.findFirst({ where }); } };', 'fail-closed'],
      ['a cast alias of args.where in updateMany (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where as object; return db.memory.updateMany({ where: w, data: { name: "x" } });'), 'fail-closed'],
      // #9971 (BLIND P3-7): the names the removed lists held, each red at the top level: no list is needed.
      ['String of a client value', 'modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { urn: String(args.urn) } });'), 'where'],
      ['decodeURIComponent of a client value', 'modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { urn: decodeURIComponent(args.urn) } });'), 'where'],
      ['inCurrentForm of a client value', 'modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { urn: inCurrentForm(args.urn) } });'), 'where'],
      ['stripUrnPrefix of a client value', 'modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { urn: stripUrnPrefix(args.urn) } });'), 'where'],
      ['hintInCurrentForm of a client value', 'modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { urn: hintInCurrentForm(args.urn) } });'), 'where'],
      ['toLowerCase of a client value at the top level', 'modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { urn: args.urn.toLowerCase() } });'), 'where'],
      ['a spread pushed into a local array (BLIND P3-3)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { urns: string[] }) => { const us: string[] = []; us.push(...args.urns); return db.memory.findMany({ where: { urn: { in: us } } }); } };', 'where'],
      // #10042 F6: a parser is the function its import names in `shared/lib/urn` (or `splitWholeNodeUrn` in `core/lib/splitNodeUrnTolerant`),
      // not any callee with its name: a look-alike local, or the name imported from another module, is a helper and is refused.
      ['a local function only NAMED like a parser (F6)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'function parseUrnInput(x: string) { return { value: x }; }\n' + resolver('return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });'), 'where'],
      ['a parser name imported from another module (F6)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import { parseUrnInput } from './lookAlike.js';\n" + resolver('return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });'), 'where'],
      ['an import of the real parser shadowed by a local of its name (F6)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        URN_IMPORT + resolver('const parseUrnInput = (x: string) => ({ value: x }); return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });'), 'where'],
      ['a parser callback from another module in a map (F6)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import { parseUrnInput } from './lookAlike.js';\n"
        + 'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { urn: { in: args.urns.map(parseUrnInput) } } }) };', 'where'],
      // #10042 N2: `where: args`, the whole client object, as the filter of a Prisma delegate call is refused (it was listed as green by design).
      ['where: args, the whole client object, in a delegate call (N2, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('return db.memory.findFirst({ where: args });'), 'fail-closed'],
      // #10042 N3: the delegate call is found through a cast or satisfies on its argument, a prebuilt const argument, a nested relation
      // `where` under `include`/`select`, and `updateManyAndReturn`.
      ['a delegate argument cast with as (N3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: w } as Prisma.MemoryFindManyArgs);'), 'fail-closed'],
      ['a delegate argument checked with satisfies (N3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: w } satisfies Prisma.MemoryFindManyArgs);'), 'fail-closed'],
      ['a prebuilt const argument (N3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; const q = { where: w, take: 5 }; return db.memory.findMany(q);'), 'fail-closed'],
      ['a nested relation where under include (N3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findFirst({ where: { id: "m" }, include: { nodes: { where: w } } });'), 'fail-closed'],
      ['a nested relation where under select, two levels down (N3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const { where } = args; return db.memory.findMany({ select: { nodes: { select: { children: { where } } } } });'), 'fail-closed'],
      ['updateManyAndReturn (N3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.updateManyAndReturn({ where: w, data: { name: "x" } });'), 'fail-closed'],
      // #10042 N1: the fail-closed channels follow a const alias and a destructured name of the client's object for EVERY caller (a spread,
      // AND/OR/NOT), not only for a delegate call's `where`. Documented and pinned: it refuses more, which is the safe side.
      ['a spread of a const alias of the client object (N1, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findFirst({ where: { ...w, deletedAt: null } });'), 'fail-closed'],
      ['an AND fed by a destructured name of the client object (N1, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { where: unknown }) => { const { where } = args; return db.memory.findMany({ where: { AND: where } }); } };', 'fail-closed'],
      ['a spread of a client object outside a delegate call (N1, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return validateFilter(schema, { where: { ...w } });'), 'fail-closed'],
      // #10131 (#10111 seat findings AT0.20913.1.1 F1, F2): a parser is the function its import names, so a namespace import of the name from
      // another module, and an import that is type-only (it is no value: the call is a helper), are refused.
      ['a namespace import of a parser name from another module (F1)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import * as u from './other.js';\n" + resolver('return db.memory.findFirst({ where: { urn: u.parseUrnInput(args.urn).value } });'), 'where'],
      ['a type-only import of the real parser (F2)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import type { parseUrnInput } from '../../../../../shared/lib/urn.js';\n" + resolver('return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });'), 'where'],
      ['a type-only specifier of the real parser (F2)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import { type parseUrnInput } from '../../../../../shared/lib/urn.js';\n" + resolver('return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });'), 'where'],
      ['a type-only namespace import of the real parser module (F2)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import type * as U from '../../../../../shared/lib/urn.js';\n" + resolver('return db.memory.findFirst({ where: { urn: U.parseUrnInput(args.urn).value } });'), 'where'],
      ['a parser re-exported by a third module is not followed: the call is refused (fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        "import { parseUrnInput } from '../../../lib/reexportUrn.js';\n" + resolver('return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });'), 'where'],
      // #10131 F3: the client's `where` under a cast, `!`, `satisfies` or parens as the filter of a delegate call (N3 unwrapped the delegate's
      // argument, not the `where` value).
      ['a where value under a cast (F3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: w as any });'), 'fail-closed'],
      ['a where value under ! (F3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: w! });'), 'fail-closed'],
      ['a where value under satisfies (F3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: w satisfies Prisma.MemoryWhereInput });'), 'fail-closed'],
      ['a where value in parens (F3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: (w) });'), 'fail-closed'],
      ['a where value under a cast, a destructured name (F3, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { m: async (_p: unknown, args: { where: unknown }) => { const { where } = args; return db.memory.findMany({ where: where as any }); } };', 'fail-closed'],
      ['a where value under a cast gets a urn key from a client value after it is built (F3)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w: Record<string, unknown> = {}; w.urn = args.urn; return db.memory.findMany({ where: w as any });'), 'where'],
      // #10131 (AT0.20913.1.2 F3): the unwrap of the delegate's argument, one row for each wrapper and each place it is read: the object literal
      // itself (`wrappedUp`) and a const argument (`findMany(q ...)`).
      ['a delegate argument with ! (N3 unwrap, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany({ where: w }!);'), 'fail-closed'],
      ['a delegate argument in parens (N3 unwrap, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; return db.memory.findMany(({ where: w }));'), 'fail-closed'],
      ['a const argument under a cast: findMany(q as X) (N3 unwrap, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; const q = { where: w }; return db.memory.findMany(q as Prisma.MemoryFindManyArgs);'), 'fail-closed'],
      ['a const argument under ! (N3 unwrap, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; const q = { where: w }; return db.memory.findMany(q!);'), 'fail-closed'],
      ['a const argument under satisfies (N3 unwrap, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; const q = { where: w }; return db.memory.findMany(q satisfies Prisma.MemoryFindManyArgs);'), 'fail-closed'],
      ['a const argument in parens (N3 unwrap, fails closed)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        resolver('const w = args.where; const q = { where: w }; return db.memory.findMany((q));'), 'fail-closed'],
    ] as const)('%s turns the guard red', (_name, file, source, kind) => {
      const hits = rawClientUrnReads(file, source);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.map((h) => h.kind)).toContain(kind);
    });

    it('the fail-closed message asks for a plain key', () => {
      const [hit] = rawClientUrnReads('modules/core/api/graphql/schema/resolvers.x.ts', resolver('return db.memory.findFirst({ where: { ...args } });'));
      expect(hit?.text).toMatch(/plain urn\/legacyUrn keys/);
    });
  });

  describe('green: a value that went through a parser, or is stored or minted, stays clean', () => {
    const resolver = (body: string) => `const Query = { memory: async (_p: unknown, args: { urn: string }, ctx: unknown) => { ${body} } };`;
    it.each([
      ['parseUrnInput', resolver('const p = parseUrnInput(args.urn); return db.memory.findFirst({ where: { urn: normalizeUrnForLookup(p.value) } });')],
      ['parseUrnInput inline', resolver('return db.memory.findFirst({ where: { urn: parseUrnInput(args.urn).value } });')],
      ['splitNodeUrn', resolver('const { memoryUrn } = splitNodeUrn(args.urn); return db.memory.findFirst({ where: { urn: memoryUrn } });')],
      ['splitWholeNodeUrn', resolver('const { memoryUrn } = splitWholeNodeUrn(args.urn); return db.memory.findFirst({ where: { legacyUrn: normalizeUrnForLookup(memoryUrn) } });')],
      ['a mapped array', 'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { urn: { in: args.urns.map((u) => parseUrnInput(u).value) } } }) };'],
      ['a stored value', resolver('const row = await db.app.findFirst({ where: { id: args.urn } }); return db.memory.findFirst({ where: { urn: row!.urn } });')],
      ['a reader on a stored value', resolver('const row = await db.app.findFirst({ where: { id: args.urn } }); return normalizeUrnForLookup(row!.urn);')],
      ['a stored value composed with a stored value', resolver("return db.memory.findFirst({ where: { urn: `${org.urn}:${row.slug}` } });")],
      // N3 (BLIND): a fail-closed channel does not fire on a filter built from fixed keys by a helper, or on a local built from the client's.
      ['a spread of a helper that builds a filter from fixed keys', resolver('return db.memory.findFirst({ where: { ...ownerWhere(args.owner), deletedAt: null } });')],
      ['an AND of a local and a boundary', resolver('const where = { deletedAt: null }; return db.memory.findMany({ where: { AND: [where, boundary(args.window)] } });')],
      ['a where returned by a helper', resolver('return db.memory.findMany({ where: scoped({ id: args.id }) });')],
      ['a database row is stored, whatever went in', resolver('const row = await db.memory.findFirst({ where: { id: args.id } }); return db.memory.findFirst({ where: { urn: row!.urn } });')],
      ['a client value in a non-urn key', resolver('return db.memory.findFirst({ where: { id: args.urn, name: args.urn } });')],
      ['a computed key whose value is stored', resolver('const col = args.urn; return db.memory.findFirst({ where: { [col]: row.id } });')],
      ['a spread of a stored object', resolver('return db.memory.findFirst({ where: { ...base, id: args.urn } });')],
      ['a client value as data (a write, out of scope)', resolver('return db.memory.create({ data: { urn: args.urn } });')],
    ])('%s', (_name, source) => {
      expect(show(rawClientUrnReads('modules/core/api/graphql/schema/resolvers.x.ts', URN_IMPORT + source))).toEqual([]);
    });

    it.each([
      ['a map over client values into a non-URN key', 'const Query = { m: async (_p: unknown, args: { names: string[] }) => db.memory.findMany({ where: { OR: args.names.map((n) => ({ name: n })) } }) };'],
      ['a map of a parser over client values, in a URN key', 'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { OR: args.urns.map((u) => ({ urn: parseUrnInput(u).value })) } }) };'],
      ['a client value pushed into a local array that feeds a non-URN key', resolver('const ids: string[] = []; ids.push(args.urn); return db.memory.findMany({ where: { id: { in: ids } } });')],
      ['a Set of parsed values', resolver('const s = new Set<string>(); s.add(parseUrnInput(args.urn).value); return db.memory.findMany({ where: { urn: { in: [...s] } } });')],
      ['a map over a fixed list', resolver("return db.memory.findMany({ where: { OR: ['a', 'b'].map((x) => ({ urn: `${org.urn}:${x}` })) } });")],
    ])('#9971 stays clean: %s', (_name, source) => {
      expect(show(rawClientUrnReads('modules/core/api/graphql/schema/resolvers.x.ts', URN_IMPORT + source))).toEqual([]);
    });

    it.each([
      // F6: an alias of the real parser is the parser (it was refused, matched by name).
      ['the real parser imported under an alias', "import { parseUrnInput as p } from '../../../../../shared/lib/urn.js';\n"
        + resolver('return db.memory.findFirst({ where: { urn: p(args.urn).value } });')],
      ['the real parser through a namespace import', "import * as U from '../../../../../shared/lib/urn.js';\n"
        + resolver('return db.memory.findFirst({ where: { urn: U.parseUrnInput(args.urn).value } });')],
      ['splitWholeNodeUrn from its own module', "import { splitWholeNodeUrn } from '../../../lib/splitNodeUrnTolerant.js';\n"
        + resolver('const { memoryUrn } = splitWholeNodeUrn(args.urn); return db.memory.findFirst({ where: { urn: memoryUrn } });')],
      ['a parser callback in a map', URN_IMPORT
        + 'const Query = { m: async (_p: unknown, args: { urns: string[] }) => db.memory.findMany({ where: { urn: { in: args.urns.map(parseUrnInput) } } }) };'],
      // N5: a cycle of binding patterns ends (it recursed without end); neither name is the client's, so nothing is refused.
      ['a cycle of destructured names (N5)', resolver('const { a } = b as { a: unknown }; const { b } = a as { b: unknown }; return db.memory.findFirst({ where: { ...a } });')],
      // N3: a prebuilt argument that is not a delegate call's stays clean, as a NodeWhere predicate does.
      ['a prebuilt const that is no delegate argument', resolver('const w = args.where; const q = { where: w }; return validateFilter(schema, q);')],
    ])('#10042 stays clean: %s', (_name, source) => {
      expect(show(rawClientUrnReads('modules/core/api/graphql/schema/resolvers.x.ts', source))).toEqual([]);
    });

    // #9971 (Rico F3, Logan): the blind spots the header NAMES are pinned as they are, so a change to one is a choice made in a diff.
    it.each([
      ['a CLEAN_RESULT name on any object answers clean, whatever went in', resolver('return db.memory.findFirst({ where: { urn: cache.count(args.urn) } });')],
      ['a relation filter fed by a client value is not refused (a KNOWN hole, #10042: the value may be an object with a URN key, and the guard cannot tell it from a scalar such as id: args.id)', resolver('return db.node.findFirst({ where: { memory: args.rel } });')],
      ['a const alias of args.where that is NOT the filter of a Prisma delegate call (a NodeWhere predicate) stays clean', resolver('const w = args.where; return validateFilter(schema, { match: 1, where: w });')],
      ['a name destructured from args, passed in a non-Prisma object, stays clean', 'const Query = { m: async (_p: unknown, args: { where: unknown }) => { const { where } = args; return firstUndeclaredField(schema, t, { match, where, sort }); } };'],
      // #10131 (AT0.20913.1.2 F3): the shapes the header names as NOT found, pinned as they are (a tainted `where` reaches a delegate call that
      // the guard does not see as one). A change to any is a choice made in a diff.
      ['an argument a helper builds (N3 blind spot)', resolver('const w = args.where; return db.memory.findMany(buildArgs({ where: w }));')],
      ['a let argument (N3 blind spot)', resolver('const w = args.where; let q = { where: w }; return db.memory.findMany(q);')],
      ['a reassigned argument (N3 blind spot)', resolver('const w = args.where; let q: Record<string, unknown> = {}; q = { where: w }; return db.memory.findMany(q);')],
      ['a delegate called by a computed name (N3 blind spot)', resolver("const w = args.where; const op = 'findMany'; return db.memory[op]({ where: w });")],
      ['a delegate called by a computed name, a string literal key (N3 blind spot)', resolver("const w = args.where; return db.memory['findMany']({ where: w });")],
      ['an argument built from a helper result, its where passed on (N3 blind spot)', resolver('const w = args.where; const q = scoped({ where: w }); return db.memory.findMany(q);')],
      ['a where value under a cast that is not a delegate call\'s filter stays clean (F3)', resolver('const w = args.where; return validateFilter(schema, { match: 1, where: w as any });')],
    ])('#9971 named blind spot, unchanged: %s', (_name, source) => {
      expect(show(rawClientUrnReads('modules/core/api/graphql/schema/resolvers.x.ts', source))).toEqual([]);
    });

    it('a handler of a file that is not a resolver map or a tool is not a source', () => {
      expect(rawClientUrnReads('modules/core/lib/x.ts', 'export const f = (a: unknown, args: { urn: string }) => db.memory.findFirst({ where: { urn: args.urn } });')).toEqual([]);
    });
  });

  describe('red on the real tree: the two doors, put back to a raw read', () => {
    const read = (f: string) => readFileSync(join(SRC, f), 'utf8');
    it('a parser removed from the wrapper is caught: appUrnFromInput stripping by hand, or calling a helper, turns the guard red (BLIND P2-1, SECURITY F2)', () => {
      const f = 'modules/auth/auth/user-app-resolution.ts';
      const src = read(f);
      for (const swap of ['stripUrnPrefix(trimmed)', 'anyHelper(trimmed)', 'trimmed.slice(8)']) {
        const mutant = src.replace('parsed = parseUrnInput(trimmed);', `parsed = { type: 'app', value: ${swap} } as typeof parsed;`);
        expect(mutant, swap).not.toBe(src);
        expect(rawClientUrnReads(f, mutant).map((h) => h.kind), swap).toContain('wrapper');
      }
    });

    it('the real tree has sources: the guard reads at least as many resolvers and tools as it did when it was written (BLIND P2-3)', () => {
      const count = (re: RegExp) => files.filter((f) => re.test(f)).reduce((n, f) => n + clientSourceCount(f, readFileSync(join(SRC, f), 'utf8')), 0);
      expect(count(/api\/graphql\/schema\/resolvers\./)).toBeGreaterThan(800);
      expect(count(/\/mcp\//)).toBeGreaterThan(70);
    });

    it('resolveAppIdentifier reading its input without a parser is caught', () => {
      const f = 'modules/auth/auth/user-app-resolution.ts';
      const src = read(f);
      expect(rawClientUrnReads(f, src)).toEqual([]);
      const mutant = src.replace(/const bare = [^;]*;/, 'const bare = stripUrnPrefix(trimmed);');
      expect(mutant).not.toBe(src);
      expect(rawClientUrnReads(f, mutant).length).toBeGreaterThan(0);
    });
  });
});
