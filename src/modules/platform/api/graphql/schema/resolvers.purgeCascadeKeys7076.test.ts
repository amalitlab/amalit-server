/**
 * #7076 — each `ON DELETE CASCADE` key in AGENT_PURGE_CASCADE_KEYS is tied to its own case (Jerry's BLIND F2 on #7070).
 * Governing rule: hrn:node:hadronmemory.com:specs:cor:dmo:010:04 ("Purging a deleted Agent": a run "reports what it would
 * remove"; one "that live data still refers to is refused, with nothing removed for it"; each removal is recorded).
 *
 * `resolvers.purgeCascades6616.test.ts` proves every reachable key is listed and every removal kind has SOME case. It
 * cannot tell a key mapped to the wrong kind, a pair of keys that one case satisfies together, a `blocker:` answer that
 * never refuses, or a listed key the report never counts. Here, per key:
 *  - REMOVES: plant a row reachable ONLY through that key; in the dry run only the key's kind moves, by exactly the
 *    planted rows; the apply deletes them (read from the table, not through the code under test) and nothing of the
 *    live Agent beside it; the applied report and the audit carry the dry run's count. A removal case whose row is also
 *    reached through another key names that key (`alsoVia`) and does not count as the key's isolated case;
 *  - BLOCKS: plant the row; the dry run names the blocker, the apply refuses with it, and the row and the purged
 *    memory's nodes are still there. The four keys below a run pin that the purged Agent's run refuses the purge (with
 *    or without the row below it) and that row stays: no row through them is ever reached;
 *  - HOLDER DECIDES: three keys answer with a kind for the purged Agent's own row and refuse for a live holder's
 *    (HOLDER_DECIDES); each has a case of both;
 *  - UNREACHABLE ALONE: the database refuses a row reachable through that key alone (the named invariant is tried
 *    here), and the case of the key it always travels with covers the row.
 * The guards at the end require a case for every key and tie each case to the registry's answer.
 * No key showed a known gap (#6626, #6592, #6616); one would be a skipped or `.fails` case naming its issue, never
 * asserted as right (the spec FIT condition on #7076).
 */
import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { insertSoftPasskey, softPasskey } from '../../../../auth/test/softPasskey.js';
import { newSigningRequestId } from '../../../../core/lib/signing/requests.js';
import { AGENT_PURGE_CASCADE_KEYS, type PurgeBlockerKind } from '../../../lib/agentPurge/purge.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

type Tomb = { id: string; systemMemoryId: string };
type Count = { kind: string; count: number };
type Live = { memoryId: string; agentId: string };

let org: { id: string; urn: string };
let owner: { id: string };
let orgAdmin: Context;
let platformAdmin: Context;

const purge = (refs: string[], apply?: boolean) =>
  M.purgeDeletedAgents({}, { input: { refs, ...(apply === undefined ? {} : { apply }) } }, platformAdmin);
const kinds = (counts: Count[]) => Object.fromEntries(counts.map((c) => [c.kind, c.count]));

let n = 0;
const slug = () => generateId().slice(-6).toLowerCase();
async function tombstone(): Promise<Tomb> {
  const agent = await M.createAgent({}, { name: `Doomed ${++n}`, orgRef: org.urn }, orgAdmin);
  const row = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
  await M.deleteAgent({}, { ref: agent.id }, orgAdmin);
  return { id: row.id, systemMemoryId: row.systemMemoryId! };
}
async function liveAgent(): Promise<Live> {
  const a = await M.createAgent({}, { name: `Stays ${++n}`, orgRef: org.urn }, orgAdmin);
  const row = await db.agent.findUniqueOrThrow({ where: { id: a.id } });
  return { memoryId: row.systemMemoryId!, agentId: row.id };
}
const nodeIn = (memoryId: string, loc: string) => {
  const unique = `${loc}-${slug()}`;
  return db.node.create({ data: { id: generateId(), memoryId, loc: unique, name: unique, role: 'info' } });
};
async function chatIn(memoryId: string, rootMemoryId = memoryId) {
  const root = await nodeIn(rootMemoryId, 'chats:room');
  return db.channel.create({ data: { id: generateId(), memoryId, loc: root.loc, name: root.loc, chatRootNodeId: root.id } });
}
const configOf = (memoryId: string) => db.memoryConfig.upsert({ where: { memoryId }, create: { memoryId }, update: {} });
const appInOrg = () => db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app-${slug()}` } });
const runOf = async (agentId: string) => {
  const app = await appInOrg();
  return db.appRun.create({ data: {
    id: generateId(), organizationId: org.id, appId: app.id, agentId, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', status: 'COMPLETED',
  } });
};

/** A comment and its target, both in `memoryId`, as the comment path writes them (the invariant is checked at commit). */
async function commentIn(memoryId: string, mark: () => Promise<void>): Promise<string> {
  const target = await nodeIn(memoryId, 'commented');
  await mark();
  return db.$transaction(async (tx) => {
    const loc = `comments:c-${slug()}`;
    const comment = await tx.node.create({ data: { id: generateId(), memoryId, loc, name: 'c', nodeType: 'comment', content: 'a comment' } });
    await tx.commentMeta.create({ data: { nodeId: comment.id, targetNodeId: target.id, threadState: 'OPEN', authorKey: `u:${owner.id}` } });
    await tx.edge.create({ data: {
      id: generateId(), memoryId, sourceId: comment.id, targetId: target.id, loc: `${loc}:anchor`, name: 'comments_on',
      governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'd'.repeat(64),
    } });
    return comment.id;
  });
}

const RP = 'purge7076.example';
/** An open signing request on a node of `memoryId`; with `sign`, a signature on it too. Returns the row ids. */
async function signedNode(memoryId: string, sign: boolean, mark: () => Promise<void>): Promise<{ requestId: string; signatureId?: string }> {
  const node = await nodeIn(memoryId, 'signed');
  if (!sign) await mark();
  const requestId = newSigningRequestId();
  const approvalHash = 'c'.repeat(64);
  await db.signingRequest.create({ data: {
    id: requestId, nodeId: node.id, revision: 1, approvalHash, payloadVersion: 'hadron-signature-v3',
    requesterUserId: owner.id, expiresAt: new Date(Date.now() + 3_600_000), state: 'open',
  } });
  if (!sign) return { requestId };
  await mark();
  const passkeyId = await insertSoftPasskey(db, owner.id, softPasskey(), { rpId: RP });
  const sig = await db.nodeSignature.create({ data: {
    nodeId: node.id, signingRequestId: requestId, signerId: owner.id, passkeyCredentialId: passkeyId, revision: 1, approvalHash,
    payloadVersion: 'hadron-signature-v3', rpId: RP, authenticatorData: new Uint8Array([...createHash('sha256').update(RP).digest(), 1, 0, 0, 0, 0]),
    clientDataJson: new Uint8Array(Buffer.from('{}')), signature: new Uint8Array(randomBytes(8)),
  } });
  return { requestId, signatureId: sig.id };
}

/**
 * Plant the rows; return their keys. A plant that needs parent rows of its own (a node, a channel, a config) creates
 * them first and then calls `mark()`, which retakes the report's baseline, so only the keyed rows move it.
 */
type Plant = (t: Tomb, live: Live, mark: () => Promise<void>) => Promise<string[]>;
/** A row of `table`, named by `key` (a SQL expression over its columns), that the purge of `t` must remove. */
interface Removes {
  removes: true; table: string; key: string; via?: string; plant: Plant;
  /** Another key that also reaches the planted row: then this is not the key's isolated case. */
  alsoVia?: string;
  /** The memory's one row of this table exists before the plant (a trigger keeps it): its whole count is the planted row. */
  oneRowPerMemory?: true;
  /** Other kinds the plant must move with the keyed row, written in the same transaction (a comment's own node and edge). */
  alsoMoves?: Record<string, number>;
}
/** A row through this key that must refuse the purge with `blocker`. */
interface Blocks { blocks: PurgeBlockerKind; table: string; key: string; plant: Plant; via?: string }
/**
 * The database refuses a row reachable through this key alone: `attempt` tries to write one, and `refusal` is the
 * invariant's own message. The case of `coveredBy` plants the row.
 */
interface Unreachable { unreachableAlone: string; coveredBy: string; attempt: (t: Tomb, live: Live) => Promise<unknown>; refusal: RegExp }
type KeyCase = Removes | Blocks | Unreachable;

const id = (table: string) => ({ table, key: 'id' });

/**
 * Keys whose registry answer is a removal kind for the purged Agent's own row (or a soft-deleted one), while a live
 * holder's row refuses with this blocker (`blockersOf`; the registry's comments). Each key has a case of both.
 */
const HOLDER_DECIDES: Readonly<Record<string, PurgeBlockerKind>> = {
  'memory_subscriptions.memory_id': 'MEMORY_SUBSCRIPTION',
  'agent_memory_items.memory_id': 'AGENT_MEMORY_ITEM',
  'scope_memories.memory_id': 'SCOPE_MEMORY',
};

/**
 * One entry per key of AGENT_PURGE_CASCADE_KEYS. `live` is a live Agent and its live system memory: a row planted with one
 * end there is reachable from the purge only through the key under test.
 */
const KEY_CASES: Record<string, KeyCase[]> = {
  // ── From the memory ──
  'nodes.memory_id': [{ removes: true, ...id('nodes'), plant: async (t) => [(await nodeIn(t.systemMemoryId, 'plain')).id] }],
  'edges.memory_id': [{
    removes: true, ...id('edges'), via: 'an edge the purged memory owns between two nodes of a live memory',
    plant: async (t, live) => {
      const [a, b] = [await nodeIn(live.memoryId, 'from'), await nodeIn(live.memoryId, 'to')];
      return [(await db.edge.create({ data: { id: generateId(), memoryId: t.systemMemoryId, sourceId: a.id, targetId: b.id, loc: `e-${a.loc}`, name: 'relates' } })).id];
    },
  }],
  'node_embeddings.memory_id': [{
    removes: true, ...id('node_embeddings'), via: 'an embedding of a live node whose memory column names the purged memory',
    plant: async (t, live) => {
      const node = await nodeIn(live.memoryId, 'embedded');
      return [(await db.nodeEmbedding.create({ data: { nodeId: node.id, memoryId: t.systemMemoryId, kind: 'abstract', provider: 'local', model: 'm', dim: 3 } })).id];
    },
  }],
  'assets.memory_id': [{
    removes: true, ...id('assets'),
    plant: async (t) => {
      const assetId = generateId();
      await db.asset.create({ data: { id: assetId, memoryId: t.systemMemoryId, filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${assetId}`, scanStatus: 'CLEAN' } });
      return [assetId];
    },
  }],
  'memory_subscriptions.memory_id': [
    {
      removes: true, ...id('memory_subscriptions'), via: 'a soft-deleted subscription',
      plant: async (t) => [(await db.memorySubscription.create({ data: { memoryId: t.systemMemoryId, organizationId: org.id, deletedAt: new Date() } })).id],
    },
    {
      blocks: 'MEMORY_SUBSCRIPTION', ...id('memory_subscriptions'), via: 'a live subscription',
      plant: async (t) => [(await db.memorySubscription.create({ data: { memoryId: t.systemMemoryId, organizationId: org.id } })).id],
    },
  ],
  'memory_members.memory_id': [{
    removes: true, table: 'memory_members', key: "memory_id || ':' || user_id",
    plant: async (t) => { await db.memoryMember.create({ data: { memoryId: t.systemMemoryId, userId: owner.id, role: 'owner' } }); return [`${t.systemMemoryId}:${owner.id}`]; },
  }],
  'memory_log.memory_id': [{
    removes: true, ...id('memory_log'),
    plant: async (t) => [String((await db.memoryLogEntry.create({ data: { memoryId: t.systemMemoryId, level: 'INFO', eventType: 'OTHER', message: 'm' } })).id)],
  }],
  'memory_licenses.memory_id': [{
    removes: true, ...id('memory_licenses'),
    plant: async (t) => [(await db.memoryLicense.create({ data: {
      memoryId: t.systemMemoryId, licenseType: 'test', seats: 1, validFrom: new Date(), validUntil: new Date(Date.now() + 86_400_000), licenseKeys: [], terms: 't',
    } })).id],
  }],
  'channels.memory_id': [{
    removes: true, ...id('channels'), via: 'a channel the purged memory holds whose chat root is a node of a live memory',
    plant: async (t, live) => [(await chatIn(t.systemMemoryId, live.memoryId)).id],
  }],
  // #6332 A1: a value about a person kept with the purged memory, narrowed to no channel.
  'chatbot_values.memory_id': [{
    removes: true, ...id('chatbot_values'), via: 'a value about a person kept with the purged memory, on no channel',
    plant: async (t, _live, mark) => {
      const app = await appInOrg();
      await mark();
      return [(await db.chatbotValue.create({ data: {
        appId: app.id, scope: 'APP', memoryId: t.systemMemoryId, userId: owner.id, shared: false, key: 'kept-with', value: { v: 1 }, writtenByKind: 'AGENT',
      } })).id];
    },
  }],
  'memory_configs.memory_id': [{ removes: true, ...id('memory_configs'), plant: async (t) => [(await configOf(t.systemMemoryId)).id] }],
  'memory_config_default_skips.memory_id': [{
    removes: true, ...id('memory_config_default_skips'),
    plant: async (t) => [(await db.memoryConfigDefaultSkip.create({ data: { memoryId: t.systemMemoryId, role: 'spec', field: 'abstract' } })).id],
  }],
  'memory_node_totals.memory_id': [{
    removes: true, table: 'memory_node_totals', key: 'memory_id', oneRowPerMemory: true,
    plant: async (t) => {
      await db.memoryNodeTotal.upsert({ where: { memoryId: t.systemMemoryId }, create: { memoryId: t.systemMemoryId, liveNodes: 1n }, update: {} });
      return [t.systemMemoryId];
    },
  }],
  'git_mirror_obligations.memory_id': [{
    removes: true, table: 'git_mirror_obligations', key: 'memory_id',
    plant: async (t, live) => {
      // node_id has no foreign key: a node of a live memory keeps the row on this key alone.
      const node = await nodeIn(live.memoryId, 'mirrored');
      await db.gitMirrorObligation.create({ data: { memoryId: t.systemMemoryId, nodeId: node.id, kind: 'WRITE', state: 'PENDING', errorClass: 'PENDING', attemptSeq: 1n } });
      return [t.systemMemoryId];
    },
  }],
  'agent_memory_items.memory_id': [
    {
      // Alone (another Agent's item on the purged memory), the row refuses: live data refers to the memory.
      blocks: 'AGENT_MEMORY_ITEM', ...id('agent_memory_items'), via: 'a live Agent\'s item on the purged memory',
      plant: async (t, live) => [(await db.agentMemoryItem.create({ data: { agentId: live.agentId, memoryId: t.systemMemoryId, role: 'read' } })).id],
    },
    {
      // The purged Agent's own item on its own memory is removed; it travels with the Agent's key too (#6630's table).
      removes: true, ...id('agent_memory_items'), via: 'the purged Agent\'s own item on its own memory', alsoVia: 'agent_memory_items.agent_id (#6630\'s table)',
      plant: async (t) => [(await db.agentMemoryItem.create({ data: { agentId: t.id, memoryId: t.systemMemoryId, role: 'read' } })).id],
    },
  ],
  'app_memory_links.memory_id': [{
    blocks: 'APP_MEMORY_LINK', table: 'app_memory_links', key: "app_id || ':' || memory_id",
    plant: async (t) => {
      const app = await appInOrg();
      await db.appMemoryLink.create({ data: { appId: app.id, memoryId: t.systemMemoryId, attachedBy: owner.id } });
      return [`${app.id}:${t.systemMemoryId}`];
    },
  }],
  'memory_shares.memory_id': [{
    blocks: 'MEMORY_SHARE', table: 'memory_shares', key: "memory_id || ':' || grantee_id",
    plant: async (t) => {
      const grantee = await db.user.create({ data: { id: generateId(), name: 'g', handle: `g-${slug()}` } });
      await db.memoryShare.create({ data: { memoryId: t.systemMemoryId, granteeId: grantee.id, grantorId: owner.id, role: 'reader' } });
      return [`${t.systemMemoryId}:${grantee.id}`];
    },
  }],
  'scope_memories.memory_id': [
    {
      blocks: 'SCOPE_MEMORY', table: 'scope_memories', key: "scope_id || ':' || memory_id", via: 'a live Agent\'s scope linking the purged memory',
      plant: async (t, live) => {
        const scope = await db.scope.create({ data: { name: `other-${slug()}`, agentId: live.agentId } });
        await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: t.systemMemoryId, position: 0 } });
        return [`${scope.id}:${t.systemMemoryId}`];
      },
    },
    {
      removes: true, table: 'scope_memories', key: "scope_id || ':' || memory_id", via: 'the purged Agent\'s own scope linking its own memory', alsoVia: 'scope_memories.scope_id',
      plant: async (t, _live, mark) => {
        const scope = await db.scope.create({ data: { name: `own-${slug()}`, agentId: t.id } });
        await mark();
        await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: t.systemMemoryId, position: 0 } });
        return [`${scope.id}:${t.systemMemoryId}`];
      },
    },
  ],

  // ── From a node of the memory ──
  'edges.source_id': [{
    removes: true, ...id('edges'), via: 'a live memory\'s edge from a node of the purged memory to a live node',
    plant: async (t, live, mark) => {
      const [from, to] = [await nodeIn(t.systemMemoryId, 'from'), await nodeIn(live.memoryId, 'to')];
      await mark();
      return [(await db.edge.create({ data: { id: generateId(), memoryId: live.memoryId, sourceId: from.id, targetId: to.id, loc: `e-${from.loc}`, name: 'relates' } })).id];
    },
  }],
  'edges.target_id': [{
    removes: true, ...id('edges'), via: 'a live memory\'s edge from a live node to a node of the purged memory',
    plant: async (t, live, mark) => {
      const [from, to] = [await nodeIn(live.memoryId, 'from'), await nodeIn(t.systemMemoryId, 'to')];
      await mark();
      return [(await db.edge.create({ data: { id: generateId(), memoryId: live.memoryId, sourceId: from.id, targetId: to.id, loc: `e-${from.loc}`, name: 'relates' } })).id];
    },
  }],
  'node_embeddings.node_id': [{
    removes: true, ...id('node_embeddings'), via: 'an embedding of a purged node whose memory column names a live memory',
    plant: async (t, live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'embedded');
      await mark();
      return [(await db.nodeEmbedding.create({ data: { nodeId: node.id, memoryId: live.memoryId, kind: 'abstract', provider: 'local', model: 'm', dim: 3 } })).id];
    },
  }],
  'node_revisions.node_id': [{
    removes: true, ...id('node_revisions'), via: 'a revision whose memory column names a live memory',
    plant: async (t, live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'revised');
      await mark();
      return [(await db.nodeRevision.create({ data: { nodeId: node.id, memoryId: live.memoryId, loc: node.loc, name: node.name, revNo: 7 } })).id];
    },
  }],
  'signing_requests.node_id': [{
    removes: true, ...id('signing_requests'), plant: async (t, _live, mark) => [(await signedNode(t.systemMemoryId, false, mark)).requestId],
  }],
  'node_signatures.node_id': [{
    removes: true, ...id('node_signatures'), via: 'a signature on a purged node (its request is on the same node: node_signature_guard)',
    plant: async (t, _live, mark) => [(await signedNode(t.systemMemoryId, true, mark)).signatureId!],
  }],
  'comment_meta.node_id': [{
    removes: true, table: 'comment_meta', key: 'node_id', via: 'a comment in the purged memory (its target is there too: hadron_check_comment_node)',
    // The comment's own node and anchor edge are written with its meta in one transaction (the invariant is checked at
    // commit), and the edge write marks its source node's edge set.
    alsoMoves: { NODE: 1, EDGE: 1, NODE_EDGE_MARK: 1 },
    plant: async (t, _live, mark) => [await commentIn(t.systemMemoryId, mark)],
  }],
  'comment_meta.target_node_id': [{
    unreachableAlone: 'hadron_check_comment_node (prisma/comment-invariants.sql) keeps a comment in its target\'s memory, so a comment row whose target is purged has its own node purged too',
    coveredBy: 'comment_meta.node_id',
    refusal: /COMMENT_INVARIANT: comment .* is not in its target's memory/,
    // A comment in a live memory on a node of the purged memory: the commit is refused.
    attempt: async (t, live) => {
      const target = await nodeIn(t.systemMemoryId, 'commented');
      await db.$transaction(async (tx) => {
        const loc = `comments:c-${slug()}`;
        const comment = await tx.node.create({ data: { id: generateId(), memoryId: live.memoryId, loc, name: 'c', nodeType: 'comment', content: 'a comment' } });
        await tx.commentMeta.create({ data: { nodeId: comment.id, targetNodeId: target.id, threadState: 'OPEN', authorKey: `u:${owner.id}` } });
      });
    },
  }],
  'node_content_validation_reports.node_id': [{
    removes: true, ...id('node_content_validation_reports'), via: 'a report whose memory column names a live memory',
    plant: async (t, live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'validated');
      await mark();
      return [(await db.nodeContentValidationReport.create({ data: {
        nodeId: node.id, memoryId: live.memoryId, nodeRevSeq: 1, validationTaskId: 'task', validationTaskRevSeq: 1, outcome: 'PASS',
      } })).id];
    },
  }],
  'private_question_holders.node_id': [{
    removes: true, table: 'private_question_holders', key: 'node_id', via: 'the holder row of a question in a purged memory',
    plant: async (t, _live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'asked');
      await mark();
      return [(await db.privateQuestionHolder.create({ data: { nodeId: node.id, holderUserId: 'u-9739' } })).nodeId];
    },
  }],
  'pending_edges.source_id': [{
    removes: true, ...id('pending_edges'), via: 'a pending edge from a purged node aimed at an address elsewhere',
    plant: async (t, _live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'pending');
      await mark();
      return [(await db.pendingEdge.create({ data: { sourceId: node.id, targetId: `hrn:node:${org.urn}:elsewhere:x` } })).id];
    },
  }],
  'node_edge_removals.source_id': [{
    removes: true, ...id('node_edge_removals'), via: 'a trace whose memory columns name a live memory',
    plant: async (t, live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'traced');
      await mark();
      return [(await db.nodeEdgeRemoval.create({ data: {
        sourceId: node.id, memoryId: live.memoryId, edgeId: generateId(), edgeLoc: 'e', targetId: generateId(), targetMemoryId: live.memoryId, targetLoc: 'gone', reason: 'test',
      } })).id];
    },
  }],
  'include_references.includer_id': [{
    removes: true, ...id('include_references'),
    plant: async (t, _live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'includer');
      await mark();
      return [(await db.includeReference.create({ data: { includerId: node.id, ordinal: 1, kind: 'loc', reference: 'x', metadataGeneration: 1 } })).id];
    },
  }],
  'include_source_coverage.includer_id': [{
    removes: true, ...id('include_source_coverage'), via: 'coverage whose source is a live memory',
    plant: async (t, live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'covered');
      await mark();
      return [(await db.includeSourceCoverage.create({ data: {
        includerId: node.id, sourceRevision: 1, sourceMemoryId: live.memoryId, sourceLoc: 'src', sourceContentFingerprint: 'f',
        sourceEncrypted: false, parserVersion: 1, metadataGeneration: 1, referenceCount: 0, state: 'COMPLETE_EMPTY',
      } })).id];
    },
  }],
  'compiled_prompt_revisions.compiled_node_id': [{
    removes: true, table: 'compiled_prompt_revisions', key: "compiled_node_id || ':' || compiled_rev_no", via: 'a compiled revision targeting a live Agent',
    plant: async (t, live, mark) => {
      const node = await nodeIn(t.systemMemoryId, 'compiled');
      await mark();
      await db.compiledPromptRevision.create({ data: {
        compiledNodeId: node.id, compiledRevNo: 1, contentHash: 'a'.repeat(64), targetKind: 'AGENT', targetAgentId: live.agentId, provenance: {}, occurrenceCount: 0,
      } });
      return [`${node.id}:1`];
    },
  }],
  'chat_root_counters.chat_root_node_id': [{
    removes: true, table: 'chat_root_counters', key: 'chat_root_node_id',
    plant: async (t, _live, mark) => {
      const root = await nodeIn(t.systemMemoryId, 'chat');
      await mark();
      return [(await db.chatRootCounter.create({ data: { chatRootNodeId: root.id } })).chatRootNodeId];
    },
  }],
  'chat_root_engine_states.chat_root_node_id': [{
    removes: true, table: 'chat_root_engine_states', key: 'chat_root_node_id',
    plant: async (t, _live, mark) => {
      const root = await nodeIn(t.systemMemoryId, 'chat');
      await mark();
      return [(await db.chatRootEngineState.create({ data: { chatRootNodeId: root.id, state: {} } })).chatRootNodeId];
    },
  }],
  'chat_turns.chat_root_node_id': [{
    removes: true, ...id('chat_turns'),
    plant: async (t, _live, mark) => {
      const root = await nodeIn(t.systemMemoryId, 'chat');
      await mark();
      return [(await db.chatTurn.create({ data: { id: generateId(), chatRootNodeId: root.id, userId: owner.id, kind: 'TURN', clientKey: 'k' } })).id];
    },
  }],
  'channels.chat_root_node_id': [{
    removes: true, ...id('channels'), via: 'a channel a live memory holds whose chat root is a node of the purged memory',
    plant: async (t, live, mark) => {
      const root = await nodeIn(t.systemMemoryId, 'chats:room');
      await mark();
      return [(await db.channel.create({ data: { id: generateId(), memoryId: live.memoryId, loc: root.loc, name: root.loc, chatRootNodeId: root.id } })).id];
    },
  }],
  'served_prompts.chat_id': [{
    removes: true, ...id('served_prompts'), via: 'a chat record naming a live Agent',
    plant: async (t, live, mark) => {
      const chat = await nodeIn(t.systemMemoryId, 'chat');
      await mark();
      const rowId = generateId();
      await db.$executeRaw`INSERT INTO served_prompts
        (id, kind, chat_id, ordinal, agent_id, pointer_level, compiled_node_id, served_rev_seq, provenance_rev_seq, compiled_content_hash)
        VALUES (${rowId}, 'CHAT', ${chat.id}, 1, ${live.agentId}, 'AGENT', ${chat.id}, 1, 1, ${'b'.repeat(64)})`;
      return [rowId];
    },
  }],

  // ── One level further ──
  'node_signatures.signing_request_id': [{
    unreachableAlone: 'node_signature_guard (prisma/signing-invariants.sql) keeps a signature on its request\'s node, so a signature whose request is purged has its own node purged too',
    coveredBy: 'node_signatures.node_id',
    refusal: /A signature must sign exactly what its request pinned/,
    // A signature on a live node whose request is on a node of the purged memory: the guard refuses the insert.
    attempt: async (t, live) => {
      const { requestId } = await signedNode(t.systemMemoryId, false, async () => undefined);
      const other = await nodeIn(live.memoryId, 'other');
      const passkeyId = await insertSoftPasskey(db, owner.id, softPasskey(), { rpId: RP });
      await db.nodeSignature.create({ data: {
        nodeId: other.id, signingRequestId: requestId, signerId: owner.id, passkeyCredentialId: passkeyId, revision: 1, approvalHash: 'c'.repeat(64),
        payloadVersion: 'hadron-signature-v3', rpId: RP, authenticatorData: new Uint8Array([...createHash('sha256').update(RP).digest(), 1, 0, 0, 0, 0]),
        clientDataJson: new Uint8Array(Buffer.from('{}')), signature: new Uint8Array(randomBytes(8)),
      } });
    },
  }],
  'register_entries.channel_id': [{
    removes: true, ...id('register_entries'), via: 'a live Agent\'s entry, and an entry naming no Agent, on a channel of the purged memory',
    plant: async (t, live, mark) => {
      const ch = await chatIn(t.systemMemoryId);
      await mark();
      const a = await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: live.agentId } });
      const b = await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id } });
      return [a.id, b.id];
    },
  }],
  'chatbot_values.channel_id': [{
    removes: true, ...id('chatbot_values'), via: 'an App value kept with no memory, narrowed to a channel of the purged memory',
    plant: async (t, _live, mark) => {
      const app = await appInOrg();
      const ch = await chatIn(t.systemMemoryId);
      await mark();
      return [(await db.chatbotValue.create({ data: { appId: app.id, scope: 'CHANNEL', channelId: ch.id, key: 'narrowed', value: { v: 2 }, writtenByKind: 'AGENT' } })).id];
    },
  }],
  'channel_members.channel_id': [{
    removes: true, ...id('channel_members'), via: 'a person\'s and a worker\'s membership of a channel of the purged memory',
    plant: async (t, live, mark) => {
      const app = await appInOrg();
      const ch = await chatIn(t.systemMemoryId);
      await mark();
      const person = await db.user.create({ data: { handle: `member-${slug()}` } });
      const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: live.agentId, name: 'Member', slug: `member-${slug()}` } });
      const a = await db.channelMember.create({ data: { channelId: ch.id, userId: person.id } });
      const b = await db.channelMember.create({ data: { channelId: ch.id, workerId: worker.id } });
      return [a.id, b.id];
    },
  }],
  'channel_read_states.channel_id': [{
    // #8886: a worker's read state also makes its member row (a trigger), in the same transaction: that row goes with the channel too.
    alsoMoves: { CHANNEL_MEMBER: 1 },
    removes: true, ...id('channel_read_states'), via: 'a live Agent\'s and a worker\'s read state on a channel of the purged memory',
    plant: async (t, live, mark) => {
      const app = await appInOrg();
      const ch = await chatIn(t.systemMemoryId);
      await mark();
      const a = await db.channelReadState.create({ data: { channelId: ch.id, agentId: live.agentId, appId: app.id } });
      const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: live.agentId, name: 'Reader', slug: `reader-${slug()}` } });
      const b = await db.channelReadState.create({ data: { channelId: ch.id, workerId: worker.id } });
      return [a.id, b.id];
    },
  }],
  'node_role_rules.config_id': [{
    removes: true, ...id('node_role_rules'), via: 'a rule with no node pointers on the purged memory\'s config',
    plant: async (t, _live, mark) => {
      const cfg = await configOf(t.systemMemoryId);
      await mark();
      return [(await db.nodeRoleRule.create({ data: { configId: cfg.id, role: 'spec' } })).id];
    },
  }],
  'scope_memories.scope_id': [{
    removes: true, table: 'scope_memories', key: "scope_id || ':' || memory_id", via: 'the purged Agent\'s own scope linking a live memory',
    plant: async (t, live, mark) => {
      const scope = await db.scope.create({ data: { name: `own-${slug()}`, agentId: t.id } });
      await mark();
      await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: live.memoryId, position: 0 } });
      return [`${scope.id}:${live.memoryId}`];
    },
  }],

  // ── Below a run of the purged Agent: any run refuses (APP_RUN), so none of these rows is ever deleted ──
  'manual_automation_pins.run_id': [{
    blocks: 'APP_RUN', table: 'manual_automation_pins', key: 'run_id', via: 'below a run of the purged Agent: the run refuses, with or without this row',
    plant: async (t) => {
      const run = await runOf(t.id);
      await db.manualAutomationPin.create({ data: { runId: run.id, pin: {} } });
      return [run.id];
    },
  }],
  'served_prompts.run_id+app_id+agent_id': [{
    blocks: 'APP_RUN', ...id('served_prompts'), via: 'below a run of the purged Agent: the run refuses, with or without this row',
    plant: async (t) => {
      const run = await runOf(t.id);
      const node = await nodeIn((await liveAgent()).memoryId, 'compiled');
      const rowId = generateId();
      await db.$executeRaw`INSERT INTO served_prompts
        (id, kind, run_id, app_id, ordinal, agent_id, pointer_level, compiled_node_id, served_rev_seq, provenance_rev_seq, compiled_content_hash)
        VALUES (${rowId}, 'RUN', ${run.id}, ${run.appId}, 1, ${t.id}, 'AGENT', ${node.id}, 1, 1, ${'e'.repeat(64)})`;
      return [rowId];
    },
  }],
  'webfetch_event_receipts.routed_run_id': [{
    blocks: 'APP_RUN', ...id('webfetch_event_receipts'), via: 'below a run of the purged Agent: the run refuses, with or without this row',
    plant: async (t) => {
      const run = await runOf(t.id);
      return [(await db.webFetchEventReceipt.create({ data: { jobId: generateId(), kind: 'changed', routedRunId: run.id } })).id];
    },
  }],
  'webfetch_poll_bindings.source_run_id': [{
    blocks: 'APP_RUN', table: 'webfetch_poll_bindings', key: 'job_id', via: 'below a run of the purged Agent: the run refuses, with or without this row',
    plant: async (t) => {
      const run = await runOf(t.id);
      const jobId = generateId();
      await db.webFetchPollBinding.create({ data: {
        jobId, sourceRunId: run.id, organizationId: org.id, appId: run.appId, agentId: t.id, entryNodeUrn: 'hrn:node:example.com:synthetic:entry', url: 'https://example.com/',
      } });
      return [jobId];
    },
  }],
};

/** Which of `keys` are still rows of `table`. `table` and `key` come only from KEY_CASES above (trusted constants). */
const present = async (table: string, key: string, keys: string[]) => {
  const rows = await db.$queryRawUnsafe<Array<{ k: string }>>(`SELECT (${key})::text AS k FROM ${table}`);
  const have = new Set(rows.map((r) => r.k));
  return keys.filter((k) => have.has(k));
};

beforeEach(async () => {
  await cleanDb(db);
  const s = slug();
  org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `purge7076-${s}.example` }, select: { id: true, urn: true } });
  owner = await db.user.create({ data: { id: generateId(), name: 'owner', handle: `own-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  orgAdmin = { db, userId: owner.id, roles: ['READER'], organizationId: org.id } as unknown as Context;
  const admin = await db.user.create({ data: { id: generateId(), name: 'pa', handle: `pa-${s}`, roles: ['ADMIN'] } });
  platformAdmin = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
});

const label = (c: Removes | Blocks) => (c.via ? ` (${c.via})` : '');
type PurgeRefused = { extensions: { code: string; refused: Array<{ blockers: Count[] }> } };
/** A row's state: 'gone' (hard-deleted), its soft-delete time, or 'live'. Three distinct answers, so a delete shows. */
const rowState = (row: { deletedAt: Date | null } | null) => (row ? (row.deletedAt?.toISOString() ?? 'live') : 'gone');
const liveState = async (live: Live) => ({
  agent: rowState(await db.agent.findUnique({ where: { id: live.agentId }, select: { deletedAt: true } })),
  memory: rowState(await db.memory.findUnique({ where: { id: live.memoryId }, select: { deletedAt: true } })),
  nodes: await db.node.count({ where: { memoryId: live.memoryId } }),
});

describe('#7076: each cascade key answers as AGENT_PURGE_CASCADE_KEYS says, on a row reachable through it alone', () => {
  for (const [key, cases] of Object.entries(KEY_CASES)) {
    for (const c of cases) {
      if ('unreachableAlone' in c) {
        it(`${key}: the database refuses a row reachable through it alone; ${c.coveredBy}'s case covers the row`, async () => {
          expect(KEY_CASES[c.coveredBy]?.some((x) => 'removes' in x && !x.alsoVia), c.unreachableAlone).toBe(true);
          expect(AGENT_PURGE_CASCADE_KEYS[key]).toBe(AGENT_PURGE_CASCADE_KEYS[c.coveredBy]);
          const live = await liveAgent();
          const t = await tombstone();
          await expect(c.attempt(t, live), c.unreachableAlone).rejects.toThrow(c.refusal);
        });
        continue;
      }
      if ('removes' in c) {
        const kind = AGENT_PURGE_CASCADE_KEYS[key]!;
        it(`${key} → ${kind}${label(c)}: the dry run counts each planted row, the apply deletes them, report and audit agree`, async () => {
          const live = await liveAgent();
          const t = await tombstone();
          let was: Record<string, number> = {};
          const mark = async () => { was = kinds((await purge([t.id])).targets[0].removes); };
          await mark();
          const planted = await c.plant(t, live, mark);
          const dry = await purge([t.id]);
          expect(dry.targets[0].purgeable, JSON.stringify(dry.targets[0].blockers)).toBe(true);
          const now = kinds(dry.targets[0].removes);
          const counted = now[kind] ?? 0;
          // Every kind's move: the key's own kind by the planted rows, and no other kind at all (a key mapped to a kind
          // that also moved would otherwise pass).
          const moved = Object.fromEntries([...new Set([...Object.keys(was), ...Object.keys(now)])]
            .map((k) => [k, (now[k] ?? 0) - (was[k] ?? 0)]).filter(([, d]) => d !== 0));
          if (c.oneRowPerMemory) {
            expect(counted, `the dry run's ${kind} is the memory's one row`).toBe(planted.length);
            expect(moved, 'no kind moves').toEqual({});
          } else {
            expect(moved, `only ${kind} moves, by the planted rows`).toEqual({ ...c.alsoMoves, [kind]: planted.length });
          }
          const liveBefore = await liveState(live);
          expect(liveBefore, 'the live Agent and its memory are live before the apply').toMatchObject({ agent: 'live', memory: 'live' });
          const applied = await purge([t.id], true);
          expect(await present(c.table, c.key, planted), 'the apply deleted every planted row').toEqual([]);
          expect(await liveState(live), 'the live Agent, its memory and its nodes are untouched').toEqual(liveBefore);
          expect(kinds(applied.targets[0].removes)[kind] ?? 0, 'applied report').toBe(counted);
          const audit = await db.agentPurgeAudit.findUniqueOrThrow({ where: { id: applied.auditId } });
          const entry = (audit.removed as Array<{ agentId: string; removed: Count[] }>).find((e) => e.agentId === t.id)!;
          expect(kinds(entry.removed)[kind] ?? 0, 'audit').toBe(counted);
        });
        continue;
      }
      it(`${key} → blocker ${c.blocks}${label(c)}: the dry run names it, the apply refuses, and the row stays`, async () => {
        const live = await liveAgent();
        const t = await tombstone();
        const planted = await c.plant(t, live, async () => undefined);
        const dry = await purge([t.id]);
        expect(dry.targets[0].purgeable).toBe(false);
        expect(kinds(dry.targets[0].blockers)[c.blocks] ?? 0).toBeGreaterThanOrEqual(1);
        const ownNodes = await db.node.count({ where: { memoryId: t.systemMemoryId } });
        const e = await purge([t.id], true).then(() => null, (err: PurgeRefused) => err);
        expect(e?.extensions.code).toBe('AGENT_PURGE_REFUSED');
        expect(kinds(e!.extensions.refused[0]!.blockers)[c.blocks] ?? 0).toBeGreaterThanOrEqual(1);
        expect(await present(c.table, c.key, planted), 'nothing removed').toEqual(planted);
        expect(await db.node.count({ where: { memoryId: t.systemMemoryId } }), 'the purged memory keeps its nodes').toBe(ownNodes);
        expect(await db.agentPurgeAudit.count()).toBe(0);
      });
    }
  }
});

describe('#7076: the cases and the registry name the same keys', () => {
  it('every key of AGENT_PURGE_CASCADE_KEYS has a case here, and no case names a key that is not listed', () => {
    expect(Object.keys(KEY_CASES).sort()).toEqual(Object.keys(AGENT_PURGE_CASCADE_KEYS).sort());
  });

  it('each key\'s cases match its answer: a blocker key a blocking case on it; a kind key an isolated removal or a refused write alone', () => {
    const wrong = Object.entries(AGENT_PURGE_CASCADE_KEYS).filter(([key, answer]) => {
      const cases = KEY_CASES[key] ?? [];
      if (answer.startsWith('blocker:')) return !cases.some((c) => 'blocks' in c && `blocker:${c.blocks}` === answer);
      const isolated = cases.some((c) => ('removes' in c && !c.alsoVia) || 'unreachableAlone' in c);
      const holderDecides = key in HOLDER_DECIDES
        && cases.some((c) => 'removes' in c) && cases.some((c) => 'blocks' in c && c.blocks === HOLDER_DECIDES[key]);
      return !(isolated || holderDecides);
    });
    expect(wrong.map(([k]) => k)).toEqual([]);
  });

  it('every blocking case refuses with its key\'s registry blocker, or the holder-decides blocker of that key', () => {
    const stray = Object.entries(KEY_CASES).flatMap(([key, cases]) => cases.filter((c): c is Blocks => 'blocks' in c)
      .filter((c) => `blocker:${c.blocks}` !== AGENT_PURGE_CASCADE_KEYS[key] && c.blocks !== HOLDER_DECIDES[key]).map(() => key));
    expect(stray).toEqual([]);
  });

  it('every holder-decides key has a removal kind as its registry answer, and a removal and a blocking case', () => {
    for (const [key, blocker] of Object.entries(HOLDER_DECIDES)) {
      expect(AGENT_PURGE_CASCADE_KEYS[key]?.startsWith('blocker:'), key).toBe(false);
      expect(KEY_CASES[key]?.some((c) => 'removes' in c), key).toBe(true);
      expect(KEY_CASES[key]?.some((c) => 'blocks' in c && c.blocks === blocker), key).toBe(true);
    }
  });
});
