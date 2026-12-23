/**
 * hadron-server#721 (BLIND P2 at 52709275): a Git sync parks an edge whose target is not synced yet as a PendingEdge; the parked
 * row keeps the file's `type:`, and a later sync whose file dropped `type:` puts it back to the default `relation`.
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
const SOURCE_ID = 'aaaa0721000000000000000000000001';
const MISSING_ID = 'aaaa0721000000000000000000000009';
const write = (entry: Record<string, unknown>) => {
  const dir = join(repoRoot(), 'source');
  mkdirSync(dir, { recursive: true });
  writeNodeFiles(dir, { id: SOURCE_ID, name: 'source', nodes: [entry] } as never);
};
const parkedType = async () => (await db.pendingEdge.findFirstOrThrow({ where: { sourceId: SOURCE_ID } })).type;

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

describe('#721 a Git-synced edge parked as pending carries its type', () => {
  it('parks the file type, and a re-sync whose file dropped `type:` resets it to relation', async () => {
    write({ id: MISSING_ID, rel: 'mentions', type: 'Mentions' });
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await parkedType()).toBe('Mentions');
    write({ id: MISSING_ID, rel: 'mentions' });
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await parkedType()).toBe('relation');
  });

  it('slice 2: a file whose `rel:` is a bare routing name and has no `type:` parks as next; an explicit `type:` wins', async () => {
    write({ id: MISSING_ID, rel: 'next.2.high-confidence' });
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await parkedType()).toBe('next');
    write({ id: MISSING_ID, rel: 'next.2.high-confidence', type: 'relation' });
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await parkedType()).toBe('relation');
  });
});

describe('#721 slice 2: a Git-synced edge whose target is synced too (a resolved edge, not a parked one)', () => {
  const A_ID = 'aaaa0721000000000000000000000002';
  const B_ID = 'aaaa0721000000000000000000000003';
  const writeResolved = (edges: Array<Record<string, unknown>>) => {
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
  const stored = async () => (await db.edge.findMany({ where: { sourceId: SOURCE_ID, deletedAt: null }, include: { target: { select: { loc: true } } } }))
    .map((e) => [e.target.loc, e.name, e.type, e.priority]).sort();

  it('a bare routing `rel:` with no `type:` is stored as next on create; an explicit `type:` wins; a plain name stays relation', async () => {
    writeResolved([{ id: A_ID, rel: 'next.2' }, { id: B_ID, rel: 'next.3', type: 'relation' }]);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await stored()).toEqual([['a', 'next.2', 'next', 0], ['b', 'next.3', 'relation', 0]]);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined(); // a re-sync of the same files changes nothing
    expect(await stored()).toEqual([['a', 'next.2', 'next', 0], ['b', 'next.3', 'relation', 0]]);
  });

  it('a re-sync never replaces the type an existing edge holds (the importer creates and does not reconcile an existing edge)', async () => {
    writeResolved([{ id: A_ID, rel: 'next.2', type: 'mentions' }, { id: B_ID, rel: 'uses' }]);
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await stored()).toEqual([['a', 'next.2', 'mentions', 0], ['b', 'uses', 'relation', 0]]);
    writeResolved([{ id: A_ID, rel: 'next.2' }, { id: B_ID, rel: 'uses' }]); // the file dropped `type:` on a routing name
    expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
    expect(await stored()).toEqual([['a', 'next.2', 'mentions', 0], ['b', 'uses', 'relation', 0]]);
  });
});
