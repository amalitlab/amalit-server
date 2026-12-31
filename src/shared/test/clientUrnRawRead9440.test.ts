/**
 * hadron-server#9440: the guard's test. The analysis, its rules and its blind spots are in `clientUrnRawRead9440.ts`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rawClientUrnReads, type RawRead } from './clientUrnRawRead9440.js';

const SRC = join(__dirname, '..', '..');

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((f) => f.split(sep).join('/'))
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.startsWith('generated/') && !/(^|\/)test\//.test(f));

const show = (hits: RawRead[]) => hits.map((h) => `${h.file}:${h.line} [${h.kind}] ${h.text}`);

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
      ['a wrapped resolver (withAuth)', 'modules/core/api/graphql/schema/resolvers.x.ts',
        'const Query = { memory: withAuth(async (_p: unknown, args: { urn: string }, ctx: unknown) => db.memory.findFirst({ where: { urn: args.urn } })) };', 'where'],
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
      ['a server-minted value', resolver("return db.memory.findFirst({ where: { urn: `${org.urn}:${slugFrom(args.urn)}` } });")],
      ['a client value in a non-urn key', resolver('return db.memory.findFirst({ where: { id: args.urn, name: args.urn } });')],
      ['a computed key whose value is stored', resolver('const col = args.urn; return db.memory.findFirst({ where: { [col]: row.id } });')],
      ['a spread of a stored object', resolver('return db.memory.findFirst({ where: { ...base, id: args.urn } });')],
      ['a client value as data (a write, out of scope)', resolver('return db.memory.create({ data: { urn: args.urn } });')],
    ])('%s', (_name, source) => {
      expect(show(rawClientUrnReads('modules/core/api/graphql/schema/resolvers.x.ts', source))).toEqual([]);
    });

    it('a handler of a file that is not a resolver map or a tool is not a source', () => {
      expect(rawClientUrnReads('modules/core/lib/x.ts', 'export const f = (a: unknown, args: { urn: string }) => db.memory.findFirst({ where: { urn: args.urn } });')).toEqual([]);
    });
  });

  describe('red on the real tree: the two doors, put back to a raw read', () => {
    const read = (f: string) => readFileSync(join(SRC, f), 'utf8');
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
