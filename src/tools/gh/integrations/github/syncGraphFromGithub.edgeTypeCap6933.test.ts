/**
 * hadron-server#6933 (cor:dmo:060:03, QOZ A): a Git file's `type:` is held to the same 64 characters as the API doors. A
 * longer one refuses the sync, whether the edge's target is present or would be parked, and the sync writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync } from 'fs';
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
const SOURCE_ID = 'aaaa6933000000000000000000000001';
const TARGET_ID = 'aaaa6933000000000000000000000002';
const MISSING_ID = 'aaaa6933000000000000000000000009';
const AT_CAP = 't'.repeat(64);
const OVER_CAP = 't'.repeat(65);
const writeNode = (name: string, id: string, nodes: Record<string, unknown>[]) => {
  const dir = join(repoRoot(), name);
  mkdirSync(dir, { recursive: true });
  writeNodeFiles(dir, { id, name, nodes } as never);
};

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

describe('#6933 the cap on a Git file\'s edge type', () => {
  it.each([['present', TARGET_ID], ['not synced yet', MISSING_ID]])('takes 64 and refuses 65 when the target is %s', async (_case, targetId) => {
    const storedTypes = async () => [
      ...(await db.edge.findMany({ where: { sourceId: SOURCE_ID } })),
      ...(await db.pendingEdge.findMany({ where: { sourceId: SOURCE_ID } })),
    ].map((e) => e.type);
    writeNode('target', TARGET_ID, []);
    writeNode('source', SOURCE_ID, [{ id: targetId, rel: 'mentions', type: OVER_CAP }]);
    expect((await syncGraphFromGithub(graph)).error).toBe('Git sync edge from "source" has a type of 65 characters; at most 64 are allowed.');
    expect(await db.node.count({ where: { id: { in: [SOURCE_ID, TARGET_ID] } } })).toBe(0);
    expect(await storedTypes()).toEqual([]);

    writeNode('source', SOURCE_ID, [{ id: targetId, rel: 'mentions', type: AT_CAP }]);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await storedTypes()).toEqual([AT_CAP]);
  });
});
