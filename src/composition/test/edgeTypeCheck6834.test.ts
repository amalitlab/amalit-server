/**
 * hadron-server#6834 (cor:dmo:060:03), the follow-ups of #6773: the database refuses a blank edge type (items 1), a loc
 * collision between two label-less types keeps answering `edge_loc_conflict` and tells the caller what to do (item 2), and the
 * type is carried by `extractParentNodeGraph` and the JSON export (item 3).
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { extractParentNodeGraph } from '../../modules/core/controller/operations/extractParentNode.js';
import { renderCanonicalJson } from '../../modules/core/lib/nodeExport.js';
import { pendingEdgeStableTargetKey } from '../../modules/core/lib/pendingEdgePromotion.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const M = resolvers.Mutation as any;
let userId: string, orgId: string, memoryId: string, a: any, b: any, c: any;
const cNode = { get id() { return c.id as string; } };
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['ADMIN'] });
const file = (rel: string) => readFileSync(new URL(`../../../prisma/${rel}`, import.meta.url), 'utf8');

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Edge check', urn: 'edgecheck6834.example' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'edgecheck6834-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { name: 'Check', urn: 'edgecheck6834.example:check', class: 'knowledge', organizationId: org.id } })).id;
  [a, b, c] = await Promise.all(['a', 'b', 'c'].map((loc) => M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc } }, ctx())));
});

describe('#6834 item 1: the database refuses a blank type', () => {
  const edgeData = (type: string, loc: string) => ({ id: generateId(), memoryId, sourceId: a.id, targetId: b.id, loc, type });
  const BLANKS: Array<[string, string]> = [['empty', ''], ['spaces', '   '], ['tab', '\t'], ['newline', '\n'], ['mixed whitespace', ' \t\r\n\f\v ']];

  it.each(BLANKS)('an edge written with a %s type is refused by chk_edges_type_not_blank', async (_label, type) => {
    await expect(db.edge.create({ data: edgeData(type, `a:blank:b`) })).rejects.toThrow(/chk_edges_type_not_blank/);
    expect(await db.edge.count({ where: { sourceId: a.id } })).toBe(0);
  });

  it.each(BLANKS)('a pending edge written with a %s type is refused by chk_pending_edges_type_not_blank', async (_label, type) => {
    await expect(db.pendingEdge.create({ data: { id: generateId(), sourceId: a.id, targetId: pendingEdgeStableTargetKey(b.id), name: 'parked', type } }))
      .rejects.toThrow(/chk_pending_edges_type_not_blank/);
    expect(await db.pendingEdge.count({ where: { sourceId: a.id } })).toBe(0);
  });

  it('an update that blanks the type of a stored edge is refused too, and the edge is unchanged', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    await expect(db.$executeRaw`UPDATE edges SET type = E'\t' WHERE id = ${e.id}`).rejects.toThrow(/chk_edges_type_not_blank/);
    expect((await db.edge.findUniqueOrThrow({ where: { id: e.id } })).type).toBe('mentions');
  });

  it('a type with a visible character among whitespace, and the default, are accepted', async () => {
    await db.edge.create({ data: edgeData(' \tx\n ', 'a:x:b') });
    await db.edge.create({ data: { ...edgeData('relation', 'a:rel:b') } });
    expect(await db.edge.count({ where: { sourceId: a.id } })).toBe(2);
  });

  it('the migrations carry the invariants file with both CHECKs NOT VALID, and a second one validates them alone', () => {
    const source = file('edge-type-invariants.sql');
    const migration = file('migrations/20261222120000_edge_type_not_blank/migration.sql');
    expect(migration).toContain(source.replace(/(ADD CONSTRAINT chk_[a-z_]+ CHECK \([\s\S]*?\n\));/g, '$1 NOT VALID;'));
    expect(migration.match(/ADD CONSTRAINT/g)).toHaveLength(2);
    expect(migration.match(/\) NOT VALID;/g)).toHaveLength(2);
    expect(migration).toMatch(/ERRCODE = 'HDPRF'/);
    const validate = file('migrations/20261222120100_edge_type_not_blank_validate/migration.sql');
    expect(validate).toMatch(/ERRCODE = 'HDPRF'/);
    const statements = validate.split('\n').filter((l) => l.trim() && !l.startsWith('--')).join('\n');
    expect(statements).toContain('ALTER TABLE "edges" VALIDATE CONSTRAINT "chk_edges_type_not_blank";');
    expect(statements).toContain('ALTER TABLE "pending_edges" VALIDATE CONSTRAINT "chk_pending_edges_type_not_blank";');
    expect(statements).not.toMatch(/\b(UPDATE|DELETE)\b/);
    expect(file('post-push.sql')).toContain('\\ir edge-type-invariants.sql');
  });
});

describe('#6834 the migrations run (BLIND P2 at e6d00d09)', () => {
  const sql = (rel: string) => file(`migrations/${rel}/migration.sql`);
  /** A raw connection in a transaction that is always rolled back (DDL is transactional), without the two CHECKs; the simple protocol takes a whole file. */
  const inRolledBack = async (body: (c: pg.Client) => Promise<void>) => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('ALTER TABLE edges DROP CONSTRAINT chk_edges_type_not_blank; ALTER TABLE pending_edges DROP CONSTRAINT chk_pending_edges_type_not_blank');
      await body(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  };
  const validated = async (c: pg.Client, name: string) =>
    (await c.query('SELECT convalidated FROM pg_constraint WHERE conname = $1', [name])).rows[0]?.convalidated;
  const insertEdge = (c: pg.Client, loc: string, type: string, target: string) =>
    c.query('INSERT INTO edges (id, memory_id, source_id, target_id, loc, type) VALUES ($1, $2, $3, $4, $5, $6)', [generateId(), memoryId, a.id, target, loc, type]);

  it('the first adds both CHECKs NOT VALID: an existing blank row stays, a new one is refused; the second then refuses with HDPRF while it exists', async () => {
    await inRolledBack(async (c) => {
      await insertEdge(c, 'a:blank:b', '\t', b.id);
      await c.query(sql('20261222120000_edge_type_not_blank'));
      expect(await validated(c, 'chk_edges_type_not_blank')).toBe(false);
      expect(await validated(c, 'chk_pending_edges_type_not_blank')).toBe(false);
      await c.query('SAVEPOINT s');
      await expect(insertEdge(c, 'a:blank:c', ' ', cNode.id)).rejects.toThrow(/chk_edges_type_not_blank/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await expect(c.query(sql('20261222120100_edge_type_not_blank_validate'))).rejects.toMatchObject({
        code: 'HDPRF', message: expect.stringContaining('1 edges and 0 pending_edges rows have a blank type'),
      });
    });
  });

  it('with no blank row the second validates both CHECKs, and a second run of the first changes nothing', async () => {
    await inRolledBack(async (c) => {
      await c.query(sql('20261222120000_edge_type_not_blank'));
      await c.query(sql('20261222120000_edge_type_not_blank'));
      await c.query(sql('20261222120100_edge_type_not_blank_validate'));
      expect(await validated(c, 'chk_edges_type_not_blank')).toBe(true);
      expect(await validated(c, 'chk_pending_edges_type_not_blank')).toBe(true);
    });
  });
});

describe('#6834 item 2: label-less types that derive one loc keep refusing, and say what to do', () => {
  const PAIRS: Array<[string, string, string]> = [
    ['has space', 'has-space', 'two types that sanitize alike'],
    ['つながり', 'リンク', 'two types with no Latin letter or digit'],
    ['связь', 'ссылка', 'two Cyrillic types'],
  ];
  const guidance = /name or a loc/;

  it.each(PAIRS)('GraphQL createEdge: %s then %s (%s) answers EDGE_LOC_CONFLICT naming a name or a loc; the first edge is unchanged', async (first, second) => {
    const kept = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: first }, ctx());
    await expect(M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: second }, ctx()))
      .rejects.toMatchObject({ extensions: { code: 'EDGE_LOC_CONFLICT' }, message: expect.stringMatching(guidance) });
    const rows = await db.edge.findMany({ where: { sourceId: a.id } });
    expect(rows.map((r) => [r.id, r.type])).toEqual([[kept.id, first]]);
  });

  it('a no-letter type collides with an unnamed default edge, and the refusal is the same', async () => {
    const plain = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id }, ctx());
    await expect(M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'つながり' }, ctx()))
      .rejects.toMatchObject({ extensions: { code: 'EDGE_LOC_CONFLICT' }, message: expect.stringMatching(guidance) });
    expect((await db.edge.findMany({ where: { sourceId: a.id } })).map((r) => [r.id, r.type])).toEqual([[plain.id, 'relation']]);
  });

  it('MCP amalit_create_edge answers [edge_loc_conflict] with the same guidance and keeps the first edge', async () => {
    const client = createTestableMcpServer({ workerCredential: null, userId, roles: ['ADMIN'], clientId: `user:${userId}` });
    expect(await client.callToolText('amalit_create_edge', { sourceUrn: a.id, targetUrn: b.id, type: 'has space' })).toMatch(/^Edge /);
    const refused = await client.callToolText('amalit_create_edge', { sourceUrn: a.id, targetUrn: b.id, type: 'has-space' });
    expect(refused).toContain('[edge_loc_conflict]');
    expect(refused).toMatch(guidance);
    expect((await db.edge.findMany({ where: { sourceId: a.id } })).map((r) => r.type)).toEqual(['has space']);
  });
});

describe('#6834 item 3: the carriers keep the type', () => {
  it('extractParentNodeGraph copies an edge with its type', async () => {
    await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: 'mentions' }, ctx());
    const source = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    // a and b are siblings at the memory root: extract each under a shared parent by nesting b under a.
    await db.node.update({ where: { id: b.id }, data: { loc: 'a:b' } });
    await db.edge.updateMany({ where: { sourceId: a.id }, data: { loc: 'a:mentions:a:b' } });
    const result = await extractParentNodeGraph(db, {
      ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: memoryId, parentLoc: 'a', name: 'extracted', rootLoc: 'extracted',
      newUrn: 'edgecheck6834.example:extracted', targetOrganizationId: source.organizationId!, newClass: 'knowledge',
      visibility: null, ownerUserId: null, groupOwnerUserId: null, vectorIndexEnabled: false, move: false, actorId: userId,
      copierReadableMemoryIds: null, principal: ctx() as never,
    });
    expect(result.edgeCount).toBe(1);
    const copied = await db.edge.findMany({ where: { memoryId: result.memoryId } });
    expect(copied.map((e) => e.type)).toEqual(['mentions']);
  });

  it('the JSON export writes a non-default type and leaves out the default', () => {
    const target = { id: 't', loc: 't' };
    const json = JSON.parse(renderCanonicalJson({
      id: 'n', memoryUrn: 'x:y', loc: 'n', name: 'n', tags: [],
      edges: [{ target, name: 'uses', type: 'relation' }, { target, name: 'uses', type: 'mentions' }] as never,
    }));
    expect(json.edges).toHaveLength(2);
    expect(json.edges[0]).not.toHaveProperty('type');
    expect(json.edges[1]).toMatchObject({ name: 'uses', type: 'mentions' });
  });
});
