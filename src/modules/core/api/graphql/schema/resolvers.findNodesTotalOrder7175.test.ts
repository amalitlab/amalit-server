/**
 * #7175 (cor:api:090, cor:api:090:04): every no-query order of findNodes, and every non-relevance order of a lexical query,
 * is a TOTAL order: the sort key, then `loc` where the order already had it, then the memory, then the node id. Rows that
 * tie on the key (the same loc in several memories, the same seq, the same timestamp) used to come back in whatever order
 * Postgres chose, so a client paging by offset could see a node twice or miss one.
 *
 * Pinned per path, on one tie group that spans four memories: the whole answer is the database's own total order, and
 * the same rows in the same order come back at every page size and offset boundary.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from './resolvers.helpers.js';
import { nodeQueries } from './resolvers.query.node.js';

const Q = nodeQueries as any;
const MEMORIES = 4;
const LOCS = 6;
let memIds: string[] = [];
let reader: string;
const ctx = (): Context => ({ workerCredential: null, db, userId: reader, roles: ['READER'] });

beforeAll(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Tie', urn: `tie-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `tie-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  for (let m = 0; m < MEMORIES; m++) {
    memIds.push((await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: `tie${m}`, urn: `${org.urn}:tie${m}` } })).id);
  }
  // Heap order must differ from (memory_id, id) order, or a missing tie-break would pass by luck: rows go in from the
  // last memory to the first, and within a memory from the highest id to the lowest.
  for (const memoryId of [...memIds].reverse()) {
    const ids = Array.from({ length: LOCS }, () => generateId()).sort().reverse();
    for (let i = 0; i < LOCS; i++) {
      await db.node.create({
        data: { id: ids[i]!, memoryId, loc: `t:${i}`, name: `N${i}`, content: 'zebra tiegroup', seq: i % 2, properties: { rank: i % 2 } } as never,
      });
    }
  }
  // One timestamp for every row: updatedAt ties everywhere.
  await db.$executeRawUnsafe(`UPDATE nodes SET updated_at = '2026-01-01T00:00:00Z' WHERE memory_id = ANY($1::text[])`, memIds);
}, 120_000);

const idsOf = (r: any): string[] => r.hits.map((h: any) => h.node.id);

/** The database's own answer: the key, then loc where the order has it, then memory, then id. */
async function expectedOrder(keyOrder: string): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM nodes WHERE memory_id = ANY($1::text[]) AND deleted_at IS NULL ORDER BY ${keyOrder} memory_id ASC, id ASC`, memIds);
  return rows.map((r) => r.id);
}

type Case = { name: string; args: Record<string, unknown>; key: string };
const filter = { memoryRefs: () => memIds, allNodeTypes: true };
const mk = (extra: Record<string, unknown>) => ({ ...extra });
const cases: Case[] = [
  { name: 'plain list, sort loc', args: mk({ sort: 'loc' }), key: 'loc ASC,' },
  { name: 'plain list, sort seq', args: mk({ sort: 'seq' }), key: 'seq ASC NULLS LAST, loc ASC,' },
  { name: 'plain list, sort updatedAt', args: mk({ sort: 'updatedAt' }), key: 'updated_at DESC, loc ASC,' },
  { name: 'where (the SQL browse path)', args: mk({ whereOn: true }), key: 'loc ASC,' },
  { name: 'sortProperty', args: mk({ sortProperty: { path: ['rank'] } }), key: `(properties #>> ARRAY['rank']::text[]) ASC NULLS LAST, loc ASC,` },
  { name: 'lexical, sort loc', args: mk({ query: 'zebra', mode: 'keyword', sort: 'loc' }), key: 'loc ASC,' },
  { name: 'lexical, sort seq', args: mk({ query: 'zebra', mode: 'keyword', sort: 'seq' }), key: 'seq ASC NULLS LAST, loc ASC,' },
  { name: 'lexical, sort updatedAt', args: mk({ query: 'zebra', mode: 'keyword', sort: 'updatedAt' }), key: 'updated_at DESC, loc ASC,' },
  { name: 'lexical, sortProperty', args: mk({ query: 'zebra', mode: 'keyword', sortProperty: { path: ['rank'] } }),
    key: `(properties #>> ARRAY['rank']::text[]) ASC NULLS LAST, loc ASC,` },
];

function inputOf(c: Case, limit: number, offset: number) {
  const { whereOn, ...rest } = c.args as any;
  const f: any = { memoryRefs: filter.memoryRefs(), allNodeTypes: true };
  if (whereOn) f.where = { path: ['rank'], as: 'number', gte: 0 };
  return { ...rest, filter: f, limit, offset };
}

describe('#7175 findNodes: every no-query order is total across memories', () => {
  for (const c of cases) {
    it(`${c.name}: the answer is the total order, at every page size`, async () => {
      const expected = await expectedOrder(c.key);
      expect(expected).toHaveLength(MEMORIES * LOCS);
      const whole = idsOf(await Q.findNodes({}, inputOf(c, 200, 0), ctx()));
      expect(whole).toEqual(expected);
      // The report's case: a limit one past the group's edge answers the same first rows.
      const shorter = idsOf(await Q.findNodes({}, inputOf(c, MEMORIES * LOCS - 1, 0), ctx()));
      expect(shorter).toEqual(expected.slice(0, MEMORIES * LOCS - 1));
      // Paging by offset, with page ends inside tie groups: no row twice, none missing.
      for (const size of [1, 5, 7]) {
        const paged: string[] = [];
        for (let off = 0; off < expected.length; off += size) {
          paged.push(...idsOf(await Q.findNodes({}, inputOf(c, size, off), ctx())));
        }
        expect(paged).toEqual(expected);
      }
    }, 60_000);
  }
});
