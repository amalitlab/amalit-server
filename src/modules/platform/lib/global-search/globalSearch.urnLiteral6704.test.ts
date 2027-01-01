/**
 * #6704 (follow-up to #6385 / #6691) — pins for the escapes of a URN term in global search. Four review seats found that
 * removing the escape at these sites left every test green (cor:api:050:01: a term is a literal substring; `_`, `%` and `\`
 * match only themselves):
 *   1. `urnPreds`: the `literal(v)` on the URN column of a non-node entity (here a memory);
 *   2. `nodeUrnPreds`: `startsWith: literal(locHead)` and the `endsWith: literal(variant)` on the memory URN.
 * Each pin creates more look-alike rows than the candidate cap (200) BEFORE the true row, every one of them readable by the
 * caller, so table order favours the look-alikes and an unescaped pattern spends the cap on them. The task-handle site
 * (a predicate-level pin) is in the proj module: resolvers.globalSearchTaskHandleLiteral6704.test.ts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { globalSearch } from './index.js';
import type { SearchEntityType, SearchField, SearchPrincipal } from './types.js';

const CROWD = 230;
let orgId: string;
let viewerId: string;
let readable: string[];

const principal = (): SearchPrincipal => ({
  viewerUserId: viewerId,
  isPlatformAdmin: false,
  accessibleMemoryIds: readable,
  orgIds: [orgId],
  viewerOrgIds: [orgId],
});
const search = (query: string, entityTypes: SearchEntityType[], fields: SearchField[]) =>
  globalSearch(db, { query, fields, entityTypes, limit: 50 }, principal());

const mkMemory = async (urn: string) => {
  const m = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn, name: 'M', class: 'knowledge' }, select: { id: true } });
  readable.push(m.id);
  return m.id;
};
/** The crowd is inserted first (table order), in one memory per row for memories, or inside one memory for nodes. */
const memoryCrowd = async (urnOf: (i: number) => string) => {
  const rows = Array.from({ length: CROWD }, (_, i) => ({ id: generateId(), organizationId: orgId, urn: urnOf(i), name: 'M', class: 'knowledge' as const }));
  await db.memory.createMany({ data: rows });
  readable.push(...rows.map((r) => r.id));
};
const nodeCrowd = (memoryId: string, locOf: (i: number) => string) =>
  db.node.createMany({ data: Array.from({ length: CROWD }, (_, i) => ({ id: generateId(), memoryId, loc: locOf(i), name: `n${i}` })) });
const mkNode = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: 'target' }, select: { id: true } });

beforeEach(async () => {
  await cleanDb(db);
  readable = [];
  const org = await db.organization.create({ data: { id: generateId(), name: 'Lit Org', urn: 's-org.com' } });
  orgId = org.id;
  viewerId = (await db.user.create({ data: { id: generateId(), handle: `gs6704-${generateId().slice(-6)}` } })).id;
});

describe('#6704 site 1: urnPreds escapes the term on a non-node entity (a memory slug may hold `_`)', () => {
  it('`_`: s-org.com:my_app finds the memory, not the myXapp crowd', async () => {
    await memoryCrowd((i) => `s-org.com:myxapp${i}`);
    const t = await mkMemory('s-org.com:my_app');
    const r = await search('s-org.com:my_app', ['memory'], ['urn']);
    expect(r.hits.map((h) => h.id)).toEqual([t]);
    expect(r.total).toBe(1);
  });
});

describe('#6704 site 2: nodeUrnPreds escapes the loc head and the memory-URN tail', () => {
  it('`_` in the loc head: s-org.com:kb:notes_a finds notes_a, not the notesXa crowd', async () => {
    const kb = await mkMemory('s-org.com:kb');
    await nodeCrowd(kb, (i) => `notesxa${i}`);
    const t = await mkNode(kb, 'notes_a');
    const r = await search('s-org.com:kb:notes_a', ['node'], ['urn']);
    expect(r.hits.map((h) => h.id)).toEqual([t.id]);
    expect(r.total).toBe(1);
  });

  it('`_` in the memory-URN tail: s-org.com:kb_x:doc finds the node of kb_x, not those of the kbXx look-alike', async () => {
    const lookalike = await mkMemory('s-org.com:kbxx');
    await nodeCrowd(lookalike, (i) => `doc${i}`);
    const kbx = await mkMemory('s-org.com:kb_x');
    const t = await mkNode(kbx, 'doc');
    const r = await search('s-org.com:kb_x:doc', ['node'], ['urn']);
    expect(r.hits.map((h) => h.id)).toEqual([t.id]);
    expect(r.total).toBe(1);
  });
});
