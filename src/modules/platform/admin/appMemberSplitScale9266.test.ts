/**
 * #9266: the apply finishes on large legacy homes, with the mapping the reviewed preview named; the preview says how large the
 * apply is; a transaction that runs out of time rolls back completely and prints its own code.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { applyMemberSplitGroup, previewMemberSplitGroup, SPLIT_APPLY_TIMEOUT_MS } from './appMemberSplitExecutor.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let owner: string, source: string, a: string, b: string, root: string;
let proofs: any[];
/** One legacy home: a chat root with `chatNodes` messages below it (App b) and one ordinary note (App a). */
async function seedHome(chatNodes: number) {
  await cleanDb(db);
  const user = await db.user.create({ data: { githubId: Math.floor(Math.random() * 10000000), githubUsername: generateId(), handle: `u-${generateId()}` } });
  owner = user.id;
  const org = await db.organization.create({ data: { name: 'Split', urn: `s-${generateId()}.example` } });
  const agent = await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: org.id, createdBy: owner } });
  const app = async (name: string) => (await db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } })).id;
  a = await app('a');
  b = await app('b');
  for (const appId of [a, b]) {
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    await db.appMember.create({ data: { appId, userId: owner, role: 'member' } });
  }
  const memory = await db.memory.create({ data: { name: 'legacy', urn: `${org.urn}:legacy`, class: 'personal', organizationId: org.id, userId: owner, createdBy: owner, appId: a, userMemoryOfAgentId: agent.id } });
  source = memory.id;
  root = (await db.node.create({ data: { memoryId: source, loc: 'chat:anywhere', name: 'chat', nodeType: 'record', data: { scope: 'private' }, createdBy: owner } })).id;
  await db.node.create({ data: { memoryId: source, loc: 'note', name: 'ordinary A', content: 'A note', createdBy: owner } });
  await db.node.createMany({ data: Array.from({ length: chatNodes }, (_, i) => ({ id: generateId(), memoryId: source, loc: `chat:anywhere:m${i}`, name: `message ${i}`, content: `message ${i}`, createdBy: owner })) });
  proofs = [{ sourceMemoryId: source, provenance: { creatingApp: { appId: a, evidenceRef: 'reviewed-source' }, chats: [{ rootNodeId: root, appId: b, evidenceRef: 'reviewed-chat' }] } }];
}
beforeEach(() => { vi.clearAllMocks(); });

describe('#9266 the apply on a large legacy home', () => {
  for (const chatNodes of [1_500, 3_003]) {
    it(`finishes ${chatNodes} nodes within the limit, with the mapping the preview named`, async () => {
      await seedHome(chatNodes);
      const preview = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
      expect(preview.manifest.blockers).toEqual([]);
      expect(preview.sizing.nodes).toBe(chatNodes + 2);
      const started = Date.now();
      const result = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: preview.manifest.proofHash });
      expect(Date.now() - started).toBeLessThan(SPLIT_APPLY_TIMEOUT_MS);
      const holdingB = result.destinations.find((d) => d.appId === b)!.memoryId;
      const holdingA = result.destinations.find((d) => d.appId === a)!.memoryId;
      // The reviewed mapping: the chat and everything under it in App b's holding, the note in App a's.
      expect(await db.node.count({ where: { memoryId: holdingB } })).toBe(chatNodes + 1);
      expect(await db.node.count({ where: { memoryId: holdingA } })).toBe(1);
      expect(await db.node.count({ where: { memoryId: source } })).toBe(0);
      for (const n of preview.manifest.nodes) expect((await db.node.findUniqueOrThrow({ where: { id: n.nodeId } })).loc).toBe(n.destLoc);
    }, 900_000);
  }

  it('the preview names the node count and the limit, and says when the apply is likely to exceed it', async () => {
    await seedHome(10);
    const small = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    expect(small.sizing).toMatchObject({ nodes: 12, applyTimeoutSeconds: SPLIT_APPLY_TIMEOUT_MS / 1000, mayExceedTimeout: false });
  });

  it('a transaction that runs out of time changes nothing, prints SPLIT_TRANSACTION_TIMEOUT, and the same proof then succeeds', async () => {
    await seedHome(50);
    const preview = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    const err = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: preview.manifest.proofHash, timeoutMs: 1 }).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect((err as {code?:string}).code).toBe('P2028'); // scripts/db/split-app-member-holdings.test.ts: P2028 prints SPLIT_TRANSACTION_TIMEOUT
    expect(await db.node.count({ where: { memoryId: source } })).toBe(52);
    expect(await db.memory.count({ where: { appMemberHolding: true, userId: owner } })).toBe(0);
    expect(await db.appMemberSplitRun.count({ where: { proofHash: preview.manifest.proofHash } })).toBe(0);
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: preview.manifest.proofHash });
    expect(await db.memory.count({ where: { appMemberHolding: true, userId: owner } })).toBe(2);
  });
});
