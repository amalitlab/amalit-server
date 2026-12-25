/**
 * hadron-server#6049: a Git sync (`syncGraphFromGithub`, also behind `amalit_sync_graph`) that writes a node's outgoing edges
 * advances the node's edge-set freshness marker, removal included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync, rmSync } from 'fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, makeTmpDir, writeNodeFiles } from '../../../../shared/test/helpers.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

vi.mock('child_process', () => ({
  execFile: vi.fn((...args: unknown[]) => {
    const cb = args[args.length - 1] as (error: null, stdout: string, stderr: string) => void;
    cb(null, '', '');
  }),
}));
vi.mock('./githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'fake-token'),
  toHttpsUrl: vi.fn((source: string) => source),
}));

let graphsPath: string;
let cleanup: () => void;
let graph: MemoryWithOrg;

vi.mock('../../../../shared/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../shared/config.js')>();
  return { ...real, get GRAPHS_PATH() { return graphsPath; } };
});

const repoRoot = () => join(graphsPath, 'test-org', 'test-repo');
const SOURCE_ID = 'aaaa6049000000000000000000000001';
const A_ID = 'aaaa6049000000000000000000000002';
const B_ID = 'aaaa6049000000000000000000000003';
const write = (edges: Array<{ id: string; rel: string }>) => {
  for (const [loc, meta] of [
    ['source', { id: SOURCE_ID, name: 'source', nodes: edges }],
    ['a', { id: A_ID, name: 'a' }],
    ['b', { id: B_ID, name: 'b' }],
  ] as const) {
    const dir = join(repoRoot(), loc);
    mkdirSync(dir, { recursive: true });
    writeNodeFiles(dir, meta as never);
  }
};
const mark = async () =>
  (await db.$queryRaw<Array<{ seq: number }>>`SELECT seq FROM node_edge_marks WHERE node_id = ${SOURCE_ID}`)[0]?.seq ?? 0;
const liveTargets = async () => (await db.edge.findMany({
  where: { sourceId: SOURCE_ID, deletedAt: null }, select: { target: { select: { loc: true } } },
})).map((e) => e.target.loc).sort();

beforeEach(async () => {
  ({ dir: graphsPath, cleanup } = makeTmpDir());
  await cleanDb(db);
  const { org, graph: created } = await createDbOrgAndGraph(db, { orgName: 'test-org', graphName: 'test/repo' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 12345 } });
  graph = await db.memory.update({
    where: { id: created.id },
    data: { source: 'git@github.com:test/repo.git', urn: 'test-org:test-repo' },
    include: { organization: true },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('#6049 Git sync advances the marker of a node whose outgoing edges it writes', () => {
  it('adds an edge, adds another, and removes one when its target file goes', async () => {
    write([{ id: A_ID, rel: 'uses' }]);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await liveTargets()).toEqual(['a']);
    const first = await mark();
    expect(first).toBeGreaterThan(0);

    write([{ id: A_ID, rel: 'uses' }, { id: B_ID, rel: 'uses' }]);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await liveTargets()).toEqual(['a', 'b']);
    const second = await mark();
    expect(second).toBeGreaterThan(first);

    // The sync removes a node whose file is gone, and the edge into it with it.
    rmSync(join(repoRoot(), 'b'), { recursive: true });
    writeNodeFiles(join(repoRoot(), 'source'), { id: SOURCE_ID, name: 'source', nodes: [{ id: A_ID, rel: 'uses' }] } as never);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await liveTargets()).toEqual(['a']);
    expect(await mark()).toBeGreaterThan(second);
  });
});
