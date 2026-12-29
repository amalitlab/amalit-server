/**
 * #9266: the apply finishes on large legacy homes, with the mapping the reviewed preview named; the preview says how large the
 * apply is; a transaction that runs out of time rolls back completely and prints its own code.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { waitUntilTablesUnlocked } from '../../../shared/test/tableLocks.js';
import { generateId } from '../../../shared/lib/id.js';
import { withSplitRefusalReport } from '../../../shared/test/splitApplyReport.js';
import { applyMemberSplitGroup as applySplitRaw, previewMemberSplitGroup, SPLIT_APPLY_TIMEOUT_MS, SPLIT_LOCKED_TABLES, splitApplyTimeoutMs, splitRoots, splitSizing } from './appMemberSplitExecutor.js';

// #9356: every apply here reports the lock holders (and the Prisma code) on a failure; see withSplitRefusalReport.
const applyMemberSplitGroup = withSplitRefusalReport(applySplitRaw, SPLIT_LOCKED_TABLES);

vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let owner: string, source: string, a: string, b: string, root: string;
let proofs: any[];
/** One legacy home: a chat root with `chatNodes` messages below it (App b) and one ordinary note (App a). */
async function seedHome(chatNodes: number) {
  await cleanDb(db);
  await waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);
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
/** The apply refuses rather than queues behind a write an earlier step left in flight: wait for the tables first. */
const settled = () => waitUntilTablesUnlocked(db, SPLIT_LOCKED_TABLES);

describe('#9266 the apply on a large legacy home', () => {
  for (const chatNodes of [1_500, 3_003]) {
    it(`finishes ${chatNodes} nodes within the limit, with the mapping the preview named`, async () => {
      await seedHome(chatNodes);
      const preview = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
      expect(preview.manifest.blockers).toEqual([]);
      expect(preview.sizing.nodes).toBe(chatNodes + 2);
      const started = Date.now();
      await settled();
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
  }, 60_000);

  it('a transaction that runs out of time changes nothing, prints SPLIT_TRANSACTION_TIMEOUT, and the same proof then succeeds', async () => {
    await seedHome(50);
    const preview = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await settled();
    const err = await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: preview.manifest.proofHash, timeoutMs: 1 }).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect((err as {code?:string}).code).toBe('P2028'); // scripts/db/split-app-member-holdings.test.ts: P2028 prints SPLIT_TRANSACTION_TIMEOUT
    expect(await db.node.count({ where: { memoryId: source } })).toBe(52);
    expect(await db.memory.count({ where: { appMemberHolding: true, userId: owner } })).toBe(0);
    expect(await db.appMemberSplitRun.count({ where: { proofHash: preview.manifest.proofHash } })).toBe(0);
    await settled();
    await applyMemberSplitGroup(db, { ownerUserId: owner, proofs, expectedProofHash: preview.manifest.proofHash });
    expect(await db.memory.count({ where: { appMemberHolding: true, userId: owner } })).toBe(2);
  }, 120_000);
});

describe('#9266 the pieces the apply is built from', () => {
  /** The first version of the roots filter, kept here as the definition the map version must equal. */
  const oldRoots = (nodes: Array<{ id: string; loc: string }>, comments: Set<string>) =>
    nodes.filter((n) => !comments.has(n.id)).filter((n) => !nodes.some((p) => p.id !== n.id && n.loc.startsWith(`${p.loc}:`))).map((n) => n.id);

  it('splitRoots equals the old definition on trees with comments, siblings, and a prefix that is not an ancestor', () => {
    const locs = ['a', 'a:b', 'a:b:c', 'a:bb', 'ab', 'x:y', 'x:y:z', 'x:q', 'solo', 'solo2:k', 'm:n:o:p'];
    for (let seed = 0; seed < 40; seed++) {
      const picked = locs.filter((_, i) => ((seed * 2654435761) >>> i) % 3 !== 0);
      const nodes = picked.map((loc, i) => ({ id: `n${i}`, loc }));
      const comments = new Set(nodes.filter((_, i) => (seed + i) % 4 === 0).map((n) => n.id));
      const byId = new Map(nodes.map((n) => [n.id, n.loc]));
      expect(splitRoots(nodes.map((n) => ({ nodeId: n.id })), (id) => byId.get(id)!, (id) => comments.has(id)).map((n) => n.nodeId)).toEqual(oldRoots(nodes, comments));
    }
  });

  it('splitRoots takes 30,000 sibling roots in well under a second (a search per pair would take minutes)', () => {
    const nodes = Array.from({ length: 30_000 }, (_, i) => ({ nodeId: `n${i}`, loc: `chat${i}` }));
    const byId = new Map(nodes.map((n) => [n.nodeId, n.loc]));
    const started = Date.now();
    expect(splitRoots(nodes, (id) => byId.get(id)!, () => false)).toHaveLength(30_000);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('the sizing says when the apply is likely to exceed the limit', () => {
    expect(splitSizing(12_000)).toEqual({ nodes: 12_000, estimatedApplySeconds: 600, applyTimeoutSeconds: 600, mayExceedTimeout: false });
    expect(splitSizing(12_001)).toMatchObject({ estimatedApplySeconds: 601, mayExceedTimeout: true });
    expect(splitSizing(63).estimatedApplySeconds).toBe(4);
  });

  it('the limit is the 10-minute default unless the call names its own', () => {
    expect(SPLIT_APPLY_TIMEOUT_MS).toBe(600_000);
    expect(splitApplyTimeoutMs({})).toBe(600_000);
    expect(splitApplyTimeoutMs({ timeoutMs: 5 })).toBe(5);
  });

  it('a transaction that runs out of time AFTER the nodes moved rolls everything back', async () => {
    await seedHome(30);
    const preview = await previewMemberSplitGroup(db, { ownerUserId: owner, proofs });
    await settled();
    const err = await applyMemberSplitGroup(db, {
      ownerUserId: owner, proofs, expectedProofHash: preview.manifest.proofHash, timeoutMs: 3_000,
      onStage: async (stage) => { if (stage === 'moved') await new Promise((r) => setTimeout(r, 3_500)); },
    }).then(() => null, (e) => e);
    expect((err as { code?: string }).code).toBe('P2028');
    expect(await db.node.count({ where: { memoryId: source } })).toBe(32);
    expect(await db.memory.count({ where: { appMemberHolding: true, userId: owner } })).toBe(0);
    expect(await db.appMemberSplitRun.count({ where: { proofHash: preview.manifest.proofHash } })).toBe(0);
  }, 120_000);
});
