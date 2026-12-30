/**
 * #6912: `syncMemory` announces each node the sync wrote through `core`'s slot `nodesUsed`, once, as a `write`
 * (cor:dmo:080:02), and a sync refused before it runs announces nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, makeTmpDir } from '../../../../../shared/test/helpers.js';
import { coreNeeds, type NodeUse } from '../../../../../modules/core/needs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('child_process', () => ({ execFile: vi.fn((...args: unknown[]) => {
  (args.at(-1) as Function)(null, { stdout: (args[1] as string[]).includes('rev-list') ? '0\n' : '', stderr: '' });
}) }));
vi.mock('../../../integrations/github/githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'fake-token'),
  toHttpsUrl: vi.fn((source: string) => source),
}));
let graphsPath: string;
vi.mock('../../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));

let cleanup: () => void;
let putBack: () => void;
let memoryId: string;
let admin: string;
let outsider: string;
let seen: Array<{ use: NodeUse; ids: string[]; client: string | undefined }>;
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'], clientId: 'pin-6912' });

beforeEach(async () => {
  ({ dir: graphsPath, cleanup } = makeTmpDir());
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'test-org', graphName: 'mirror-memory' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 12345 } });
  await db.memory.update({ where: { id: graph.id }, data: { urn: 'test-org:mirror-memory', source: 'git@github.com:test/repo.git', readBranch: 'main' } });
  memoryId = graph.id;
  admin = (await db.user.create({ data: { handle: 'gm6912-admin', roles: ['READER'] } })).id;
  outsider = (await db.user.create({ data: { handle: 'gm6912-outsider', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const repo = join(graphsPath, 'test-org', 'mirror-memory');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '---\nid: aaaa6912000000000000000000000001\nname: Root\n---\nRoot body\n');
  writeFileSync(join(repo, 'child.md'), '---\nid: aaaa6912000000000000000000000002\nname: Child\n---\nChild body\n');
  putBack = coreNeeds.clearForTests();
  putBack();
  seen = [];
  coreNeeds.provide('nodesUsed', 'pin-6912', (_db, use, nodes, user) => {
    seen.push({ use, ids: nodes.map((n) => n.id), client: user.clientId ?? undefined });
  });
});

afterEach(() => {
  putBack();
  cleanup();
});

describe('#6912 syncMemory announces through nodesUsed', () => {
  it('one write naming each node the sync wrote; a refused caller announces nothing', async () => {
    await expect(M.syncMemory!(null, { ref: memoryId }, ctx(outsider))).rejects.toThrow();
    expect(seen).toEqual([]);

    await M.syncMemory!(null, { ref: memoryId }, ctx(admin));
    const written = (await db.node.findMany({ where: { memoryId, deletedAt: null }, select: { id: true } })).map((n) => n.id).sort();
    expect(written).toHaveLength(2);
    expect(seen.map((s) => ({ ...s, ids: [...s.ids].sort() }))).toEqual([{ use: 'write', ids: written, client: 'pin-6912' }]);
  });
});
