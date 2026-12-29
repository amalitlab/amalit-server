/**
 * amalit-server#9356: every test that calls the split apply goes through `withSplitRefusalReport`, so a SPLIT_TABLES_BUSY in CI names
 * the backends that hold the locked tables (the apply itself stays NOWAIT and carries no detail). It reports; it never retries.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { generateId } from '../../../shared/lib/id.js';
import { previewMemberSplitGroup, applyMemberSplitGroup, SPLIT_LOCKED_TABLES } from './appMemberSplitExecutor.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let owner: string, proofs: any[];
beforeEach(async () => {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
  owner = (await db.user.create({ data: { githubId: Math.floor(Math.random() * 1e8), githubUsername: generateId(), handle: `u-${generateId()}` } })).id;
  const org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  const agent = await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } });
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  const a = await app('a'), b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  const source = (await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent.id } })).id;
  const root = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
  await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere:msg', name: 'message', content: 'B message', createdBy: owner } });
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: root, appId: b, evidenceRef: 'reviewed-chat' }] } }];
});

describe('#9356 withSplitRefusalReport', () => {
  it('names the backend that holds a locked table when the apply is refused, and keeps the typed refusal as the cause', async () => {
    const apply = withSplitRefusalReport(applyMemberSplitGroup, SPLIT_LOCKED_TABLES);
    const p = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let ready!: () => void; const isReady = new Promise<void>((r) => { ready = r; });
    const held = db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE org_members IN ROW EXCLUSIVE MODE');
      ready(); await released;
    }, { timeout: 30_000, maxWait: 10_000 });
    await isReady;
    let err: any = null;
    try { await apply(db, { ownerUserId: owner, proofs, expectedProofHash: p.manifest.proofHash }); } catch (e) { err = e; } finally { release(); await held; }
    expect(err.message).toContain('SPLIT_TABLES_BUSY');
    expect(err.message).toContain('lock holders on');
    expect(err.message).toMatch(/"relation": "org_members"/);
    expect(err.message).toMatch(/"granted": true/);
    expect(err.cause.message).toBe('SPLIT_TABLES_BUSY');
  });

  it('passes a success through and keeps a non-Prisma error and a Prisma error code intact', async () => {
    const ok = withSplitRefusalReport((async () => 'done') as any, SPLIT_LOCKED_TABLES);
    expect(await ok(db, {})).toBe('done');
    const plain = new Error('STALE_SPLIT_PROOF');
    await expect(withSplitRefusalReport((async () => { throw plain; }) as any, SPLIT_LOCKED_TABLES)(db, {})).rejects.toBe(plain);
    const prismaLike = Object.assign(new Error('timeout'), { code: 'P2028', meta: { x: 1 } });
    const err: any = await withSplitRefusalReport((async () => { throw prismaLike; }) as any, SPLIT_LOCKED_TABLES)(db, {}).then(() => null, (e: any) => e);
    expect(err.code).toBe('P2028');
    expect(err.message).toContain('prisma code=P2028');
  });
});
