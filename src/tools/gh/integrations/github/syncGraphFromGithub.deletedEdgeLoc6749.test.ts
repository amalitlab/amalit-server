/** #6749 (cor:int:010:01, cor:dmo:010:04): a soft-deleted edge on the loc a declared edge derives gives the address up; the Git sync creates the live edge there. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync, writeFileSync } from 'fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, makeTmpDir } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { describeSyncOutcome, syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

vi.mock('child_process', () => ({ execFile: vi.fn((...args: unknown[]) => {
  (args.at(-1) as Function)(null, { stdout: '', stderr: '' });
}) }));
vi.mock('./githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'fake-token'),
  toHttpsUrl: vi.fn((source: string) => source),
}));
let graphsPath: string;
let cleanup: () => void;
let graph: MemoryWithOrg;
vi.mock('../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
const root = () => join(graphsPath, 'test-org', 'edge-memory');
const file = (name: string, body: string, front = '') => {
  mkdirSync(root(), { recursive: true });
  writeFileSync(join(root(), `${name}.md`), `---\nname: ${name}\n${front}---\n${body}\n`);
};
/** A file with a stable node id, so another file can name it as an edge target. */
const target = (name: string, id: string) => file(name, 'target', `id: ${id}\n`);
/** A file whose frontmatter declares one outgoing edge `rel` to the node `to`. */
const source = (name: string, to: string, rel = 'r') => file(name, 'source', `nodes:\n  - id: ${to}\n    rel: ${JSON.stringify(rel)}\n`);
const at = (loc: string) => db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc } });
const edges = () => db.edge.findMany({ where: { memoryId: graph.id }, orderBy: { id: 'asc' } });
const live = async () => (await edges()).filter((e) => e.deletedAt === null);
const bury = (id: string) => db.edge.update({ where: { id }, data: { deletedAt: new Date() } });
const buried = (loc: string, id: string) => `${loc}__deleted-${id}`;

beforeEach(async () => {
  ({ dir: graphsPath, cleanup } = makeTmpDir());
  await cleanDb(db);
  const { org, graph: created } = await createDbOrgAndGraph(db, { orgName: 'test-org', graphName: 'edge-memory' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 12345 } });
  graph = await db.memory.update({ where: { id: created.id }, data: {
    urn: 'test-org:edge-memory', source: 'git@github.com:test/repo.git', readBranch: 'main',
  }, include: { organization: true } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

/** `a` declares `r` to `b`; the first sync writes the edge at its derived loc `a:r:b`. */
async function synced() {
  target('b', 'tgtb');
  source('a', 'tgtb');
  const first = await syncGraphFromGithub(graph);
  expect(first.error).toBeUndefined();
  const [edge] = await live();
  expect(edge!.loc).toBe('a:r:b');
  return edge!;
}

describe('#6749 a soft-deleted edge on the derived loc', () => {
  it('the sync creates the live edge there, and the deleted edge moves to its archived loc', async () => {
    const old = await synced();
    await bury(old.id);
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toBeUndefined();
    const rows = await edges();
    expect(rows).toHaveLength(2);
    const fresh = rows.find((e) => e.deletedAt === null)!;
    expect(fresh).toMatchObject({ loc: 'a:r:b', name: 'r', sourceId: old.sourceId, targetId: 'tgtb', locAuthored: false });
    expect(fresh.id).not.toBe(old.id);
    expect(rows.find((e) => e.id === old.id)).toMatchObject({ loc: buried('a:r:b', old.id) });
    expect((rows.find((e) => e.id === old.id)!).deletedAt).not.toBeNull();
  });

  it('a second sync changes nothing: the same live edge, no second one', async () => {
    const old = await synced();
    await bury(old.id);
    await syncGraphFromGithub(graph);
    const before = await edges();
    const again = await syncGraphFromGithub(graph);
    expect(again.error).toBeUndefined();
    expect(await edges()).toEqual(before);
  });

  it('a deleted edge with other endpoints holds the same address: it too gives it up', async () => {
    target('b', 'tgtb');
    target('c', 'tgtc');
    source('a', 'tgtb');
    const a = (await (async () => { file('a', 'source'); await syncGraphFromGithub(graph); return at('a'); })());
    const stray = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: a.id, targetId: 'tgtc', loc: 'a:r:b', name: 'r', deletedAt: new Date() } });
    source('a', 'tgtb');
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toBeUndefined();
    const rows = await edges();
    expect(rows.filter((e) => e.deletedAt === null).map((e) => [e.loc, e.targetId])).toEqual([['a:r:b', 'tgtb']]);
    expect(rows.find((e) => e.id === stray.id)).toMatchObject({ loc: buried('a:r:b', stray.id) });
  });

  it('a deleted edge with another name holds the same address: it too gives it up', async () => {
    target('b', 'tgtb');
    file('a', 'source');
    await syncGraphFromGithub(graph);
    const a = await at('a');
    const stray = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: a.id, targetId: 'tgtb', loc: 'a:r:b', name: 'other', deletedAt: new Date() } });
    source('a', 'tgtb');
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toBeUndefined();
    const rows = await edges();
    expect(rows.filter((e) => e.deletedAt === null).map((e) => [e.loc, e.name])).toEqual([['a:r:b', 'r']]);
    expect(rows.find((e) => e.id === stray.id)).toMatchObject({ loc: buried('a:r:b', stray.id), name: 'other' });
  });

  it('a LIVE edge of another relationship on the address is still refused, and the whole sync rolls back', async () => {
    target('b', 'tgtb');
    target('c', 'tgtc');
    file('a', 'source');
    await syncGraphFromGithub(graph);
    const a = await at('a');
    const squatter = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: a.id, targetId: 'tgtc', loc: 'a:r:b', name: 'r' } });
    source('a', 'tgtb');
    file('fresh', 'written in the same sync');
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toContain('already occupied by a different edge');
    expect(await db.node.findFirst({ where: { memoryId: graph.id, loc: 'fresh' } })).toBeNull();
    expect(await edges()).toMatchObject([{ id: squatter.id, loc: 'a:r:b', deletedAt: null }]);
  });

  it('a name with two loc spellings: a live edge under the older spelling is the edge, a deleted one at the current spelling is not (#4583)', async () => {
    target('b', 'tgtb');
    source('a', 'tgtb', 'a\u{1F600}b');
    await syncGraphFromGithub(graph);
    const [edge] = await live();
    expect(edge!.loc).toBe('a:a--b:b');
    const migrated = await db.edge.update({ where: { id: edge!.id }, data: { loc: 'a:a-b:b' } });
    const ghost = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: edge!.sourceId, targetId: 'tgtb', loc: 'a:a--b:b', name: migrated.name, deletedAt: new Date() } });
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toBeUndefined();
    const rows = await edges();
    expect(rows.filter((e) => e.deletedAt === null).map((e) => [e.id, e.loc])).toEqual([[migrated.id, 'a:a-b:b']]);
    expect(rows.find((e) => e.id === ghost.id)).toMatchObject({ loc: 'a:a--b:b' });
    expect(rows).toHaveLength(2);
  });

  it('a file that no longer declares the edge brings no live edge back, and the deleted row is untouched', async () => {
    const old = await synced();
    await bury(old.id);
    file('a', 'source without the edge');
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toBeUndefined();
    expect(await live()).toEqual([]);
    expect(await edges()).toMatchObject([{ id: old.id, loc: 'a:r:b' }]);
  });

  it('a parked edge promoted by the sync takes the address from a deleted edge, too', async () => {
    target('b', 'tgtb');
    file('x', 'a node of the memory the repo does not own');
    await syncGraphFromGithub(graph);
    const x = await at('x');
    await db.pendingEdge.create({ data: { id: generateId(), sourceId: x.id, targetId: 'tgtl', name: 'r', description: '' } });
    const stray = await db.edge.create({ data: { id: generateId(), memoryId: graph.id, sourceId: x.id, targetId: 'tgtb', loc: 'x:r:late', name: 'r', deletedAt: new Date() } });
    target('late', 'tgtl');
    const result = await syncGraphFromGithub(graph);
    expect(result.error).toBeUndefined();
    const rows = await edges();
    expect(rows.filter((e) => e.deletedAt === null).map((e) => [e.loc, e.targetId])).toEqual([['x:r:late', 'tgtl']]);
    expect(rows.find((e) => e.id === stray.id)).toMatchObject({ loc: buried('x:r:late', stray.id) });
    expect(await db.pendingEdge.count({ where: { sourceId: x.id } })).toBe(0);
  });
});
