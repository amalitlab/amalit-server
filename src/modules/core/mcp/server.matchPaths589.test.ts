/**
 * #589 — `amalit_match_paths` and the `matchPaths` query: the nodes of one memory whose stored
 * `properties.appliesWhen.changedPathGlobs` match any of the caller's paths
 * (hrn:node:hadronmemory.com:specs:cor:api:020:01). Both surfaces, one rule.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../api/graphql/formatError.js';
import { coreNeeds, type NodeUse } from '../needs.js';
import { assertRateReadiness } from '../../auth/lib/rateLimit/index.js';
import { atRateBoundary, RATE_BOUNDARY_CROSS_MS, RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../shared/test/rateWindow.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
const QUERY = `query($m: ID!, $p: [String!]!, $r: String) {
  matchPaths(memoryRef: $m, paths: $p, parentRel: $r) {
    matches { urn loc name patterns appliesWhen }
    skipped { urn loc reason }
  }
}`;

const UNREADABLE = 'Memory not found or invalid. Use amalit_list_memories to see what is available.';
const DART = { changedPathGlobs: ['**/*.dart'], diffPredicate: 'removes-enum-value', signals: ['enum\\s+\\w+'] };

let memId: string;
let memUrn: string;
let readerId: string;
let outsiderId: string;

const mcpFor = (userId: string) => createTestableMcpServer({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}` });
const call = (args: Record<string, unknown>, userId = readerId) =>
  mcpFor(userId).callTool('amalit_match_paths', { memoryUrn: memUrn, ...args }) as Promise<{
    content: Array<{ text: string }>;
    isError?: boolean;
  }>;
const text = async (args: Record<string, unknown>, userId = readerId) => (await call(args, userId)).content[0].text;

/**
 * The shared client, naming each memory, node or alias model it is asked for. It sees top-level model access only: a
 * lookup through a transaction client or raw SQL is not recorded, so an empty list speaks for the model calls alone.
 */
function watchedDb(base: typeof db = db) {
  const touched: string[] = [];
  const client = new Proxy(base, {
    get(target, prop) {
      if (prop === 'memory' || prop === 'node' || prop === 'urnAlias') touched.push(prop);
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { client, touched };
}

async function gql(variables: Record<string, unknown>, userId = readerId, client: typeof db = db) {
  const res = await server.executeOperation(
    { query: QUERY, variables: { m: memId, ...variables } },
    { contextValue: { db: client, roles: ['READER'], userId } as unknown as Context },
  );
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  return res.body.singleResult as unknown as {
    data: { matchPaths: { matches: Array<Record<string, any>>; skipped: Array<Record<string, any>> } } | null;
    errors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
  };
}
const locs = async (paths: string[], parentRel?: string) =>
  (await gql({ p: paths, r: parentRel })).data!.matchPaths.matches.map((m) => m.loc);

const node = (loc: string, properties: unknown, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: memId, loc, name: `Gate ${loc}`, properties, ...extra } as any });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'acme', urn: 'acme.com' } });
  const mem = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'acme.com:gates', name: 'gates', class: 'knowledge', visibility: 'ORGANIZATION' },
  });
  memId = mem.id;
  memUrn = 'hrn:mem:acme.com:gates';
  const mk = async (githubId: number, handle: string) =>
    (await db.user.create({ data: { githubId, githubUsername: handle, handle, roles: [] } })).id;
  readerId = await mk(589001, 'mp-reader');
  outsiderId = await mk(589002, 'mp-outsider');
  await db.orgMember.create({ data: { organizationId: org.id, userId: readerId, role: 'READER' } });
  await node('review:dart', { appliesWhen: DART, severity: 'blocker' });
});

describe('#589 matching', () => {
  it('returns a matching node with its stored appliesWhen, unevaluated, on both surfaces', async () => {
    const r = await gql({ p: ['lib/a/b.dart'] });
    expect(r.errors).toBeUndefined();
    expect(r.data!.matchPaths).toEqual({
      matches: [{
        urn: 'hrn:node:acme.com:gates:review:dart', loc: 'review:dart', name: 'Gate review:dart',
        patterns: ['**/*.dart'], appliesWhen: DART,
      }],
      skipped: [],
    });
    const out = await call({ paths: ['lib/a/b.dart'] });
    expect(out.isError).toBeFalsy();
    expect(out.content[0].text).toContain('hrn:node:acme.com:gates:review:dart');
    expect(out.content[0].text).toContain('Gate review:dart');
    // jsonb does not keep key order, so the value is compared, not the text.
    const printed = /appliesWhen: (.*)/.exec(out.content[0].text)![1];
    expect(JSON.parse(printed)).toEqual(DART);
  });

  it('leaves out a node none of whose patterns match', async () => {
    expect(await locs(['README.md'])).toEqual([]);
    expect(await text({ paths: ['README.md'] })).toContain('Found 0 node(s)');
  });

  it('names only the patterns that matched, and returns nodes in loc order', async () => {
    await node('review:b', { appliesWhen: { changedPathGlobs: ['docs/*.md', 'lib/**', 'nothing'] } });
    await node('review:a', { appliesWhen: { changedPathGlobs: ['lib/a/?.dart'] } });
    const matches = (await gql({ p: ['lib/a/b.dart'] })).data!.matchPaths.matches;
    expect(matches.map((m) => m.loc)).toEqual(['review:a', 'review:b', 'review:dart']);
    expect(matches[1].patterns).toEqual(['lib/**']);
  });

  it('parentRel limits to the node and its subtree, on a segment boundary', async () => {
    const any = { appliesWhen: { changedPathGlobs: ['**'] } };
    await node('review', any);
    await node('reviews:other', any);
    await node('elsewhere', any);
    expect(await locs(['x.dart'], 'review')).toEqual(['review', 'review:dart']);
    expect(await locs(['x.dart'], 'hrn:node:acme.com:gates:review')).toEqual(['review', 'review:dart']);
    const out = await text({ paths: ['x.dart'], parentRel: 'review' });
    expect(out).toContain('Found 2 node(s)');
    // The tool's description gives the caller the same boundary.
    expect(mcpFor(readerId).toolDescription('amalit_match_paths')).toContain('(`review` takes `review:x`, never `reviews:x`)');
  });

  it('reads a parentRel as a literal loc: % and _ are not wildcards', async () => {
    const any = { appliesWhen: { changedPathGlobs: ['**'] } };
    for (const loc of ['a_b', 'a_b:in', 'axb:out', 'p%', 'p%:in', 'pq:out']) await node(loc, any);
    expect(await locs(['x'], 'a_b')).toEqual(['a_b', 'a_b:in']);
    expect(await locs(['x'], 'p%')).toEqual(['p%', 'p%:in']);
  });

  it('skips and names a node whose stored patterns are not a usable list of strings', async () => {
    await node('review:string', { appliesWhen: { changedPathGlobs: '**/*.dart' } });
    await node('review:mixed', { appliesWhen: { changedPathGlobs: ['**/*.dart', 5] } });
    await node('review:huge', { appliesWhen: { changedPathGlobs: ['a'.repeat(1025)] } });
    await node('review:many', { appliesWhen: { changedPathGlobs: Array.from({ length: 101 }, () => '**') } });
    await node('review:none', { appliesWhen: { diffPredicate: 'x' } });
    await node('review:null', { appliesWhen: { changedPathGlobs: null } });
    const r = (await gql({ p: ['lib/a.dart'] })).data!.matchPaths;
    expect(r.matches.map((m) => m.loc)).toEqual(['review:dart']);
    expect(r.skipped.map((s) => s.loc)).toEqual(['review:huge', 'review:many', 'review:mixed', 'review:string']);
    const out = await text({ paths: ['lib/a.dart'] });
    for (const loc of ['review:huge', 'review:mixed', 'review:string']) expect(out).toContain(`acme.com:gates:${loc}`);
  });

  it('skips and names a stored pattern that starts with /, which can never match, on both surfaces', async () => {
    await node('review:abs', { appliesWhen: { changedPathGlobs: ['**/*.dart', '/lib/**'] } });
    const r = (await gql({ p: ['lib/a.dart'] })).data!.matchPaths;
    expect(r.matches.map((m) => m.loc)).toEqual(['review:dart']);
    expect(r.skipped).toEqual([expect.objectContaining({ loc: 'review:abs', reason: expect.stringContaining('"/"') })]);
    const out = await text({ paths: ['lib/a.dart'] });
    expect(out).toContain('acme.com:gates:review:abs');
    expect(out).toContain('starts with "/"');
  });

  it('prints each match with its own loc: line, and flattens every line break in what it prints', async () => {
    const breaks = ['\u0085', '\v', '\f', '\r', '\n', '\u2028', '\u2029'];
    for (const [i, ch] of breaks.entries()) {
      await node(`brk:n${i}`, { appliesWhen: { changedPathGlobs: [`**/*.dart`, `x${ch}y`], note: `a${ch}b` } }, { name: `Name${ch}Two${i}` });
    }
    const out = await text({ paths: ['lib/a.dart'], parentRel: 'brk' });
    expect(out).toContain(`Found ${breaks.length} node(s)`);
    for (const i of breaks.keys()) expect(out).toContain(`  loc: brk:n${i}\n`);
    // Every printed line is a known line of the answer, never a fragment a stored value split off.
    for (const line of out.split(/\n/).filter((l) => l !== '')) {
      expect(line, line).toMatch(/^(Found \d+ node\(s\)\.|- \*\*Name .*\*\*|  (loc|urn|matched|appliesWhen): .*)$/);
    }
    expect(out).not.toMatch(/[\u0085\v\f\r\u2028\u2029]/);
    expect(out).toContain('**Name Two0**');
  });

  it('leaves out soft-deleted nodes', async () => {
    await node('review:gone', { appliesWhen: DART }, { deletedAt: new Date() });
    expect(await locs(['a.dart'])).toEqual(['review:dart']);
  });

  it('leaves out comment nodes, whatever their properties say', async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'acme.com' } });
    const author = await db.user.create({ data: { githubId: 589003, githubUsername: 'mp-author', handle: 'mp-author', roles: [] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: author.id, role: 'ADMIN' } });
    const made = await createTestableMcpServer({ workerCredential: null, userId: author.id, roles: ['ADMIN'], clientId: `user:${author.id}` })
      .callToolText('amalit_create_comment', { targetRef: 'hrn:node:acme.com:gates:review:dart', body: 'Is this right?' });
    expect(made).toContain('Commented.');
    const comment = await db.node.findFirstOrThrow({ where: { memoryId: memId, nodeType: 'comment' } });
    await db.node.update({ where: { id: comment.id }, data: { properties: { appliesWhen: DART } } });
    expect(await locs(['a.dart'])).toEqual(['review:dart']);
    // What the search cannot return anchors no subtree either.
    const anchored = await gql({ p: ['a.dart'], r: comment.loc });
    expect(anchored.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(anchored.errors?.[0]?.message).toContain('no live node');
  });

  it('refuses a call whose stored patterns cost more than the step budget, on both surfaces', async () => {
    const long = `a${'*'.repeat(1022)}b`;
    await db.node.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({
        id: generateId(), memoryId: memId, loc: `stars:n${i}`, name: 'n',
        properties: { appliesWhen: { changedPathGlobs: Array.from({ length: 100 }, () => long) } },
      })),
    });
    const r = await gql({ p: ['a'] });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(r.errors?.[0]?.message).toContain('The path patterns cost too much to match against these paths.');
    expect(r.errors?.[0]?.message).toContain('Send fewer paths or narrow the search with parentRel.');
    const out = await text({ memoryUrn: memUrn, paths: ['a'] });
    expect(out).toContain('[bad_user_input]');
    expect(out).toContain('The path patterns cost too much to match against these paths.');
  }, 60_000);

  it('refuses, never truncates, when more than 1000 nodes carry patterns', async () => {
    await db.node.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({
        id: generateId(), memoryId: memId, loc: `many:n${i}`, name: 'n', properties: { appliesWhen: DART },
      })),
    });
    const r = await gql({ p: ['a.dart'] });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    // Narrowed by parentRel it answers.
    expect(await locs(['a.dart'], 'many')).toHaveLength(1000);
  });

  it('reads an encrypted memory without a session key: names, locs and properties are stored in plaintext', async () => {
    await db.memory.update({ where: { id: memId }, data: { isEncrypted: true } });
    expect(await locs(['a.dart'])).toEqual(['review:dart']);
  });
});

describe('#589 refusals', () => {
  it('answers an unreadable memory byte for byte as an unknown one, naming no node', async () => {
    const denied = await call({ paths: ['a.dart'] }, outsiderId);
    const unknown = await call({ paths: ['a.dart'], memoryUrn: 'hrn:mem:acme.com:no-such' }, outsiderId);
    expect(denied).toEqual(unknown);
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toBe(UNREADABLE);

    for (const m of [memId, memUrn]) {
      const r = await gql({ m, p: ['a.dart'] }, outsiderId);
      expect(r.errors?.[0]?.extensions?.code).toBe('MEMORY_NOT_FOUND');
      expect(JSON.stringify(r)).not.toContain('review:dart');
    }
  });

  it('a parentRel in another memory the caller cannot read is refused as a missing memory, byte for byte as an unknown one', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other.com' } });
    await db.memory.create({
      data: { id: generateId(), organizationId: other.id, urn: 'other.com:secret', name: 's', class: 'knowledge', visibility: 'ORGANIZATION' },
    });
    const real = await gql({ p: ['a.dart'], r: 'hrn:node:other.com:secret:review' });
    const none = await gql({ p: ['a.dart'], r: 'hrn:node:other.com:no-such:review' });
    // Same refusal code; the message echoes the reference the caller sent, so only that differs.
    expect(real.errors?.[0]?.extensions?.code).toBe('MEMORY_NOT_FOUND');
    expect(none.errors?.[0]?.extensions?.code).toBe('MEMORY_NOT_FOUND');
    expect(real.errors![0].message.replace('secret', 'X')).toBe(none.errors![0].message.replace('no-such', 'X'));
    expect(real.data).toBeNull();
    const mcp = (r: string) => call({ paths: ['a.dart'], parentRel: r });
    expect((await mcp('hrn:node:other.com:secret:review')).isError).toBe(true);
    expect((await mcp('hrn:node:other.com:secret:review')).content[0].text.replace('secret', 'X'))
      .toBe((await mcp('hrn:node:other.com:no-such:review')).content[0].text.replace('no-such', 'X'));
  });

  it('refuses a parentRel with no live node at or under its loc, on both surfaces', async () => {
    await node('review:gone', { appliesWhen: DART }, { deletedAt: new Date() });
    for (const rel of ['nothing:here', 'review:gone', 'hrn:node:acme.com:gates:nothing:here']) {
      const r = await gql({ p: ['a.dart'], r: rel });
      expect(r.errors?.[0]?.extensions?.code, rel).toBe('BAD_USER_INPUT');
      expect(r.errors?.[0]?.message, rel).toContain('no live node at or under that loc in this memory or what it inherits');
      const out = await call({ paths: ['a.dart'], parentRel: rel });
      expect(out.isError, rel).toBe(true);
      expect(out.content[0].text, rel).toContain('[bad_user_input]');
    }
    // A live node without patterns still anchors the subtree, and a node under the loc counts.
    await node('review:plain', { note: 'x' });
    expect((await gql({ p: ['a.dart'], r: 'review:plain' })).errors).toBeUndefined();
    await node('deep:child:leaf', { note: 'x' });
    expect((await gql({ p: ['a.dart'], r: 'deep' })).errors).toBeUndefined();
  });

  // GraphQL only: what MCP answers for such a `memoryUrn` is older than this tool and is tracked as hadron-server#7459.
  it.each([
    ['a NUL', 'hrn:mem:acme.com:ga\u0000tes'],
    ['a lone high surrogate', 'hrn:mem:acme.com:gates\ud800'],
    ['a lone low surrogate', 'hrn:mem:acme.com:\udc00gates'],
  ])('refuses a memoryRef holding %s before any memory is looked up', async (_name, m) => {
    const watched = watchedDb();
    const r = await gql({ m, p: ['a.dart'] }, readerId, watched.client);
    // The platform's answer for a reference that can name nothing; parentRel is a loc and answers BAD_USER_INPUT.
    expect(r.errors?.[0]?.extensions?.code).toBe('URN_NOT_QUALIFIED');
    expect(watched.touched).toEqual([]);
    // Control: the same watch does record the lookup of a reference that can name a memory.
    const control = watchedDb();
    expect((await gql({ m: memUrn, p: ['a.dart'] }, readerId, control.client)).errors).toBeUndefined();
    expect(control.touched).toContain('memory');
  });

  it('answers an ambiguous parent memory the caller reads no claimant of as a missing one', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other.com' } });
    for (const slug of ['first', 'second']) {
      await db.memory.create({
        data: {
          id: generateId(), organizationId: other.id, urn: `other.com:${slug}`, legacyUrn: 'other.com:old', name: slug,
          class: 'knowledge', visibility: 'ORGANIZATION',
        },
      });
    }
    const insider = await db.user.create({ data: { githubId: 589004, githubUsername: 'mp-insider', handle: 'mp-insider', roles: [] } });
    await db.orgMember.create({ data: { organizationId: other.id, userId: insider.id, role: 'READER' } });
    await db.orgMember.create({ data: { organizationId: (await db.organization.findFirstOrThrow({ where: { urn: 'acme.com' } })).id, userId: insider.id, role: 'READER' } });
    const shared = 'hrn:node:other.com:old:review';
    const gone = 'hrn:node:other.com:no-such:review';
    // Control: the address really is ambiguous, as a caller who reads the claimants is told.
    const told = await gql({ p: ['a.dart'], r: shared }, insider.id);
    expect(told.errors?.[0]?.extensions?.code).not.toBe('MEMORY_NOT_FOUND');
    expect(told.errors?.[0]?.message).toMatch(/ambiguous/i);

    const hidden = await gql({ p: ['a.dart'], r: shared });
    const missing = await gql({ p: ['a.dart'], r: gone });
    expect(hidden.errors?.[0]?.extensions?.code).toBe('MEMORY_NOT_FOUND');
    expect(hidden.errors![0].message.replaceAll('other.com:old', 'X'))
      .toBe(missing.errors![0].message.replaceAll('other.com:no-such', 'X'));
    // MCP answers both with its one unreadable-memory refusal, which echoes no address.
    for (const parentRel of [shared, gone]) {
      const out = await call({ paths: ['a.dart'], parentRel });
      expect(out.isError, parentRel).toBe(true);
      expect(out.content[0].text, parentRel).toBe(UNREADABLE);
    }
  });

  it('accepts a parentRel holding a valid surrogate pair', async () => {
    await node('emoji:\u{1F600}', { appliesWhen: DART });
    expect(await locs(['a.dart'], 'emoji:\u{1F600}')).toEqual(['emoji:\u{1F600}']);
  });

  it.each([
    ['a NUL', 'review\u0000x'],
    ['a lone high surrogate', 'review:\ud800'],
    ['a lone low surrogate', 'review:\udc00x'],
  ])('refuses a parentRel holding %s with BAD_USER_INPUT, on both surfaces', async (_name, rel) => {
    const r = await gql({ p: ['a.dart'], r: rel });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(JSON.stringify(r)).not.toContain('INTERNAL');
    const out = await call({ paths: ['a.dart'], parentRel: rel });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('[bad_user_input]');
    expect(out.content[0].text).not.toMatch(/internal/i);
  });

  it('refuses a parentRel that names a node of another readable memory', async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'acme.com' } });
    await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: 'acme.com:second', name: 's', class: 'knowledge', visibility: 'ORGANIZATION' },
    });
    const r = await gql({ p: ['a.dart'], r: 'hrn:node:acme.com:second:review' });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
  });

  it.each([
    ['an empty path list', []],
    ['1001 paths', Array.from({ length: 1001 }, (_, i) => `f${i}`)],
    ['a path of 1025 characters', ['a'.repeat(1025)]],
    ['an empty path', ['']],
    ['an absolute path', ['/etc/passwd']],
    ['a path starting with ./', ['lib/a.dart', './lib/a.dart']],
  ])('refuses %s', async (_name, paths) => {
    const r = await gql({ p: paths });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    const out = await call({ paths });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('[bad_user_input]');
  });

  it('names the entry of a ./ path and does not echo it, as for a leading /', async () => {
    const r = await gql({ p: ['ok.dart', './secret-name.dart'] });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(r.errors?.[0]?.message).toContain('paths[1]');
    expect(r.errors?.[0]?.message).not.toContain('secret-name');
    const out = (await call({ paths: ['ok.dart', './secret-name.dart'] })).content[0].text;
    expect(out).toContain('[bad_user_input]');
    expect(out).toContain('paths[1]');
    expect(out).not.toContain('secret-name');
    // A dot inside a path is not a ./ prefix.
    expect(await locs(['a./b.dart', '.hidden/x.dart'])).toEqual(['review:dart']);
  });

  it('accepts exactly 1000 paths of 1024 characters', async () => {
    const paths = Array.from({ length: 1000 }, (_, i) => `${i}/`.padEnd(1019, 'a') + '.dart');
    expect(await locs(paths)).toEqual(['review:dart']);
  });

  it('refuses an unqualified memory URN', async () => {
    const out = await call({ memoryUrn: 'gates', paths: ['a.dart'] });
    expect(out.isError).toBe(true);
    const r = await gql({ m: 'gates', p: ['a.dart'] });
    expect(['BAD_USER_INPUT', 'URN_NOT_QUALIFIED']).toContain(r.errors?.[0]?.extensions?.code);
  });

  it('takes no diff and asks a multi-actor caller for no session', () => {
    const mcp = mcpFor(readerId);
    expect(mcp.toolParamSchema('amalit_match_paths', 'paths')).toBeDefined();
    expect(() => mcp.toolParamSchema('amalit_match_paths', 'diff')).toThrow();
    // The caller-session gate would add this parameter; server.callerSessionGate1701.test.ts holds the whole list.
    expect(() => mcp.toolParamSchema('amalit_match_paths', 'session')).toThrow();
  });
});

describe('#7005 what a successful call leaves behind', () => {
  let putBack: () => void;
  let seen: Array<{ use: NodeUse; locs: string[] }>;
  beforeEach(() => {
    // A snapshot, restored at once: the call needs the composition's fillers (the required slots), so they stay, and
    // `afterEach` restores the snapshot again to drop the filler this test adds beside them.
    putBack = coreNeeds.clearForTests();
    putBack();
    seen = [];
    coreNeeds.provide('nodesUsed', 'matchpaths-7005', (_db, use, nodes) => { seen.push({ use, locs: nodes.map((n) => n.loc) }); });
  });
  afterEach(() => putBack());

  it('records one read of exactly the nodes it returned', async () => {
    await node('review:other', { appliesWhen: { changedPathGlobs: ['docs/**'] } });
    await gql({ p: ['lib/a.dart'] });
    expect(seen).toEqual([{ use: 'read', locs: ['review:dart'] }]);
  });

  it('records no use when nothing matched', async () => {
    await gql({ p: ['README.md'] });
    // The door announces the call with an empty list; a missing announcement would not pass.
    expect(seen).toEqual([{ use: 'read', locs: [] }]);
  });

  // #8172: the limiter counts in fixed 60 s windows on the database clock, so two calls that straddle a window boundary
  // land in two buckets and the second is admitted. The 'controlled boundary' case puts the clock 1.5 s before a boundary
  // (atRateBoundary, #6605) and holds the second call until past it; withinOneRateWindow (#3074) starts the sequence with
  // enough of a window left that both calls share it.
  it.each([['ordinary', false], ['controlled boundary', true]] as const)('is admitted against the FAN_OUT_READS rate limit, and refused once the limit is spent (%s)', async (_label, forceBoundary) => {
    await assertRateReadiness(db);
    await db.rateLimitPolicy.update({
      where: { fieldClass: 'FAN_OUT_READS' },
      data: { principalLimit: 1, keyLimit: 100, ipLimit: 100, enforcementMode: 'ENFORCING' },
    });
    const clock = forceBoundary ? await atRateBoundary(db, 60) : undefined;
    const base = clock?.db ?? db;
    await withinOneRateWindow(base, 'FAN_OUT_READS');
    const admitted = watchedDb(base);
    const first = await gql({ p: ['lib/a.dart'] }, readerId, admitted.client);
    expect(first.errors).toBeUndefined();
    expect(admitted.touched).toContain('memory');
    if (clock) await new Promise((r) => setTimeout(r, RATE_BOUNDARY_CROSS_MS));
    const refused = watchedDb(base);
    const second = await gql({ p: ['lib/a.dart'] }, readerId, refused.client);
    expect(second.errors?.[0]?.extensions?.code).toBe('RATE_LIMITED');
    // The refusal comes before any memory is looked up: it says nothing about which memory was asked for.
    expect(refused.touched).toEqual([]);
    const buckets = await db.rateLimitBucket.findMany({ where: { fieldClass: 'FAN_OUT_READS', dimension: 'principal' } });
    expect(buckets.map((b) => b.used)).toEqual([1n]);
    if (clock) expect(buckets[0]!.windowStart.getTime()).toBe(clock.boundary);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
