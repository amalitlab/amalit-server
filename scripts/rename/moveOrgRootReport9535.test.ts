/**
 * amalit-server#9535 N3 (Axel, BLIND delta on #8274; acceptance by Victor and Xabat): `--apply` and `--resume` print the
 * full `lossyJson` list (table, id, memory, loc) and its note, as the dry run does, so a row the move left out cannot be
 * missed. The note says how to do the hand step safely (`cor:dmo:060:04`). Counts and digest do not change.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../src/shared/test/helpers.js';
import { LOSSY_JSON_NOTE, applyMove, applyReport, countsOf, digestOf, expectedOf, planMove } from './moveOrgRoot.js';

const OLD = 'hadronmemory.com';
const BIG = '12345678901234567890';

const ids: Record<string, string> = {};
let memoryId: string;

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: OLD, graphName: 'dev' });
  memoryId = graph.id;
  const principal = await db.principal.create({ data: { name: OLD, kind: 'org' } });
  await db.organization.update({ where: { id: org.id }, data: { principalId: principal.id } });
  const slug = (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { urn: true } })).urn.split(':').pop()!;
  ids.a = (await createDbNode(db, { memoryId, loc: 'notes:a', name: 'A', content: `See hrn:node:${OLD}:${slug}:notes:b.` })).id;
  ids.b = (await createDbNode(db, { memoryId, loc: 'notes:b', name: 'B', content: `See hrn:node:${OLD}:${slug}:notes:a.` })).id;
  ids.edge = (await db.edge.create({ data: { memoryId, sourceId: ids.a, targetId: ids.b, loc: 'refs:b', data: { see: `hrn:node:${OLD}:${slug}:notes:b` } } })).id;
});

/** One node and one edge whose JSON a read and write would round. */
async function leaveOneNodeAndOneEdgeOut() {
  await db.$executeRawUnsafe(`UPDATE edges SET data = jsonb_set(data, '{n}', '${BIG}'::jsonb) WHERE id = $1`, ids.edge);
  await db.$executeRawUnsafe(`UPDATE nodes SET properties = '{"n": ${BIG}}'::jsonb WHERE id = $1`, ids.a);
}

const listed = [
  { table: 'nodes', id: '', memoryId: '', loc: 'notes:a' },
  { table: 'edges', id: '', memoryId: '', loc: 'refs:b' },
];
const expectedList = () => listed.map((r) => ({ ...r, id: r.table === 'nodes' ? ids.a : ids.edge, memoryId }));
const sorted = <T extends { table: string }>(rows: readonly T[]) => [...rows].sort((x, y) => x.table.localeCompare(y.table));

describe('#9535 N3 --apply and --resume print the full lossyJson list and its note', { timeout: 60_000 }, () => {
  it('--apply prints the node and the edge left out (table, id, memory, loc) and the note; counts and digest unchanged', async () => {
    await leaveOneNodeAndOneEdgeOut();
    const dry = await planMove(db);
    const expected = expectedOf(dry);
    const report = applyReport('apply', await applyMove(db, expected, { mode: 'apply' }));
    expect(sorted(report.lossyJson)).toEqual(sorted(expectedList()));
    expect(report.lossyJsonNote).toBe(LOSSY_JSON_NOTE);
    expect(report.applied).toEqual(expected.counts);
    expect(digestOf(dry)).toBe(expected.digest);
  });

  it('--resume afterwards prints the same list and the note', async () => {
    await leaveOneNodeAndOneEdgeOut();
    await applyMove(db, expectedOf(await planMove(db)), { mode: 'apply' });
    const fresh = await planMove(db);
    const report = applyReport('resume', await applyMove(db, expectedOf(fresh), { mode: 'resume' }));
    expect(report.mode).toBe('resume');
    expect(sorted(report.lossyJson)).toEqual(sorted(expectedList()));
    expect(report.lossyJsonNote).toBe(LOSSY_JSON_NOTE);
    expect(report.applied).toEqual(countsOf(fresh));
  });

  it('with nothing left out, the list is empty and the note still printed', async () => {
    const report = applyReport('apply', await applyMove(db, expectedOf(await planMove(db)), { mode: 'apply' }));
    expect(report.lossyJson).toEqual([]);
    expect(report.lossyJsonNote).toBe(LOSSY_JSON_NOTE);
    expect(report).toMatchObject({ nodesWritten: 2, edgesWritten: 1, nodesSkipped: 0, edgesSkipped: 0 });
  });

  it('the note says the whole row is left, how to write a node (rev_seq and refresh), and not to round the JSON', () => {
    expect(LOSSY_JSON_NOTE).toMatch(/WHOLE ROW/);
    expect(LOSSY_JSON_NOTE).toMatch(/advance rev_seq/);
    expect(LOSSY_JSON_NOTE).toMatch(/revision_content_hash = 'refresh'/);
    expect(LOSSY_JSON_NOTE).toMatch(/TAMPERED instead of SUPERSEDED/);
    expect(LOSSY_JSON_NOTE).toMatch(/rounds the number/);
  });
});
