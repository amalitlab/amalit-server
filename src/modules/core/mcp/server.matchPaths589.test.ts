/**
 * #589 — `hadron_match_paths` and the `matchPaths` query: the nodes of one memory whose stored
 * `properties.appliesWhen.changedPathGlobs` match any of the caller's paths
 * (hrn:node:hadronmemory.com:specs:cor:api:020:01). Both surfaces, one rule.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { formatGraphQLError } from '../../../composition/api/graphql/formatError.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
const QUERY = `query($m: ID!, $p: [String!]!, $r: String) {
  matchPaths(memoryRef: $m, paths: $p, parentRel: $r) {
    matches { urn loc name patterns appliesWhen }
    skipped { urn loc reason }
  }
}`;

const UNREADABLE = 'Memory not found or invalid. Use hadron_list_memories to see what is available.';
const DART = { changedPathGlobs: ['**/*.dart'], diffPredicate: 'removes-enum-value', signals: ['enum\\s+\\w+'] };

let memId: string;
let memUrn: string;
let readerId: string;
let outsiderId: string;

const mcpFor = (userId: string) => createTestableMcpServer({ userId, roles: ['READER'], clientId: `user:${userId}` });
const call = (args: Record<string, unknown>, userId = readerId) =>
  mcpFor(userId).callTool('hadron_match_paths', { memoryUrn: memUrn, ...args }) as Promise<{
    content: Array<{ text: string }>;
    isError?: boolean;
  }>;
const text = async (args: Record<string, unknown>, userId = readerId) => (await call(args, userId)).content[0].text;

async function gql(variables: Record<string, unknown>, userId = readerId) {
  const res = await server.executeOperation(
    { query: QUERY, variables: { m: memId, ...variables } },
    { contextValue: { db, roles: ['READER'], userId } as unknown as Context },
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

  it('leaves out soft-deleted nodes', async () => {
    await node('review:gone', { appliesWhen: DART }, { deletedAt: new Date() });
    expect(await locs(['a.dart'])).toEqual(['review:dart']);
  });

  it('leaves out comment nodes, whatever their properties say', async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'acme.com' } });
    const author = await db.user.create({ data: { githubId: 589003, githubUsername: 'mp-author', handle: 'mp-author', roles: [] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: author.id, role: 'ADMIN' } });
    const made = await createTestableMcpServer({ userId: author.id, roles: ['ADMIN'], clientId: `user:${author.id}` })
      .callToolText('hadron_create_comment', { targetRef: 'hrn:node:acme.com:gates:review:dart', body: 'Is this right?' });
    expect(made).toContain('Commented.');
    const comment = await db.node.findFirstOrThrow({ where: { memoryId: memId, nodeType: 'comment' } });
    await db.node.update({ where: { id: comment.id }, data: { properties: { appliesWhen: DART } } });
    expect(await locs(['a.dart'])).toEqual(['review:dart']);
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
    expect(await text({ memoryUrn: memUrn, paths: ['a'] })).toContain('[bad_user_input]');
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

  it('a parentRel in another memory the caller cannot read answers as a missing parent', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other.com' } });
    await db.memory.create({
      data: { id: generateId(), organizationId: other.id, urn: 'other.com:secret', name: 's', class: 'knowledge', visibility: 'ORGANIZATION' },
    });
    const real = await gql({ p: ['a.dart'], r: 'hrn:node:other.com:secret:review' });
    const none = await gql({ p: ['a.dart'], r: 'hrn:node:other.com:no-such:review' });
    expect(real).toEqual(none);
    expect(real.data!.matchPaths.matches).toEqual([]);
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
  ])('refuses %s', async (_name, paths) => {
    const r = await gql({ p: paths });
    expect(r.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    const out = await call({ paths });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain('[bad_user_input]');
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
    expect(mcp.toolParamSchema('hadron_match_paths', 'paths')).toBeDefined();
    expect(() => mcp.toolParamSchema('hadron_match_paths', 'diff')).toThrow();
  });
});
