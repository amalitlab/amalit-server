/**
 * #6616 — the Agent purge report names every row an apply deletes, with its count. Governing rule:
 * hrn:node:hadronmemory.com:specs:cor:dmo:010:04 ("Purging a deleted Agent": a run "reports what it would remove", and each
 * removal is recorded with "who, when and what"); #5839 acceptance 1 and 4. Gate: CHECKED T1 (Xenophon), with Vera's four
 * FIT deltas binding; Holger's ruling on QLU (A): a chat's served prompts go with the chat and the purge counts them.
 *
 * Acceptance, each pinned red first:
 *  1. for every table a purge empties through a cascade, with a row present, the dry run, the applied report and the
 *     persisted audit name its kind with the number of rows the apply actually deleted (counted from the table itself,
 *     before and after, never through the code under test);
 *  2. rows are counted through the node, not through their own `memory_id` (FIT delta 4: a revision, validation report
 *     or edge-removal trace whose memory column names another memory still goes with its node);
 *  3. a row that two removed parents could each claim (a channel and its chat root, an embedding's memory and node, a
 *     scope link's scope and memory, a register entry's Agent and channel) is counted once per call;
 *  4. a guard: every `ON DELETE CASCADE` key reachable from a purged memory or from a purged Agent's scopes (the live
 *     catalog, so `served_prompts_chat_fkey`, raw SQL only, is seen) has a disposition in AGENT_PURGE_CASCADE_KEYS, and
 *     every removal kind named there has a case in acceptance 1.
 */
import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { insertSoftPasskey, softPasskey } from '../../../../auth/test/softPasskey.js';
import { newSigningRequestId } from '../../../../core/lib/signing/requests.js';
import { PENDING_EDGE_STABLE_TARGET_PREFIX } from '../../../../core/lib/pendingEdgePromotion.js';
import { AGENT_PURGE_CASCADE_KEYS } from '../../../lib/agentPurge/purge.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

type Tomb = { id: string; urn: string; systemMemoryId: string };
type Count = { kind: string; count: number };

let org: { id: string; urn: string };
let owner: { id: string };
let orgAdmin: Context;
let platformAdmin: Context;

const purge = (refs: string[], apply?: boolean) =>
  M.purgeDeletedAgents({}, { input: { refs, ...(apply === undefined ? {} : { apply }) } }, platformAdmin);
const kinds = (counts: Count[]) => Object.fromEntries(counts.map((c) => [c.kind, c.count]));
/** One kind's total over every target of a report (or an audit's entries). */
const total = (targets: Array<{ removes?: Count[]; removed?: Count[] }>, kind: string) =>
  targets.reduce((sum, t) => sum + (kinds(t.removes ?? t.removed ?? [])[kind] ?? 0), 0);

let n = 0;
async function tombstone(name = `Doomed ${++n}`): Promise<Tomb> {
  const agent = await M.createAgent({}, { name, orgRef: org.urn }, orgAdmin);
  const row = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
  await M.deleteAgent({}, { ref: agent.id }, orgAdmin);
  return { id: row.id, urn: row.urn, systemMemoryId: row.systemMemoryId! };
}

/** A live Agent with its own live system memory: the "other" memory and the Agent that stays. */
async function liveAgent(name = `Stays ${++n}`) {
  const a = await M.createAgent({}, { name, orgRef: org.urn }, orgAdmin);
  return db.agent.findUniqueOrThrow({ where: { id: a.id } });
}

const nodeIn = (memoryId: string, loc: string) => {
  const unique = `${loc}-${generateId().slice(-6).toLowerCase()}`;
  return db.node.create({ data: { id: generateId(), memoryId, loc: unique, name: unique, role: 'info' } });
};

async function chatIn(memoryId: string, rootMemoryId = memoryId) {
  const root = await nodeIn(rootMemoryId, 'chats:room');
  return db.channel.create({ data: { id: generateId(), memoryId, loc: root.loc, name: root.loc, chatRootNodeId: root.id } });
}

/** The memory's config (one per memory). */
const configOf = (memoryId: string) => db.memoryConfig.upsert({ where: { memoryId }, create: { memoryId }, update: {} });

async function appInOrg() {
  return db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app-${generateId().slice(-6).toLowerCase()}` } });
}

const RP = 'purge6616.example';
const sha = (s: string) => createHash('sha256').update(s).digest();

/** Every row of a table, by its key: what an apply deleted is the keys present before and gone after. */
type Snapshot = Set<string>;

interface Case {
  kind: string;
  /** Other report kinds whose rows are in the same table: the report's kinds together account for what it deleted. */
  with?: string[];
  table: string;
  /** The key that names a row of `table` (a SQL expression over the table's columns). */
  key: string;
  /** Plant rows that go with the purge of `t`; `other` is a live memory, `stays` a live Agent. */
  plant: (t: Tomb, other: { memoryId: string; agentId: string }) => Promise<void>;
}

const CASES: Case[] = [
  {
    kind: 'NODE_REVISION', table: 'node_revisions', key: 'id',
    // Its own memory column names another memory (as after a move): it goes with its node (FIT delta 4).
    plant: async (t, other) => {
      const node = await nodeIn(t.systemMemoryId, 'revised');
      await db.nodeRevision.create({ data: { nodeId: node.id, memoryId: other.memoryId, loc: node.loc, name: node.name, revNo: 7 } });
    },
  },
  {
    kind: 'SIGNING_REQUEST', table: 'signing_requests', key: 'id',
    plant: async (t) => { await signedNode(t.systemMemoryId, { sign: false }); },
  },
  {
    kind: 'NODE_SIGNATURE', table: 'node_signatures', key: 'id',
    plant: async (t) => { await signedNode(t.systemMemoryId, { sign: true }); },
  },
  {
    kind: 'COMMENT_META', table: 'comment_meta', key: 'node_id',
    // A comment is always in its target's memory (hadron_check_comment_node), so one in the purged memory is the case.
    plant: async (t) => { await commentIn(t.systemMemoryId); },
  },
  {
    kind: 'NODE_CONTENT_VALIDATION_REPORT', table: 'node_content_validation_reports', key: 'id',
    plant: async (t, other) => {
      const node = await nodeIn(t.systemMemoryId, 'validated');
      await db.nodeContentValidationReport.create({ data: {
        nodeId: node.id, memoryId: other.memoryId, nodeRevSeq: 1, validationTaskId: 'task', validationTaskRevSeq: 1, outcome: 'PASS',
      } });
    },
  },
  {
    kind: 'PENDING_EDGE', table: 'pending_edges', key: 'id',
    // One whose source is in the purged memory (the cascade), and two a live memory holds that are aimed at a node of the
    // purged memory, by id and by the stable key, which the removal deletes explicitly (#6474; Andi's LOCAL F1). A
    // loc-keyed one aimed at the purged memory waits for an address and stays: the oracle sees it survive.
    plant: async (t, other) => {
      const node = await nodeIn(t.systemMemoryId, 'pending');
      await db.pendingEdge.create({ data: { sourceId: node.id, targetId: `hrn:node:${org.urn}:elsewhere:x` } });
      const target = await nodeIn(t.systemMemoryId, 'aimed-at');
      for (const targetId of [target.id, `${PENDING_EDGE_STABLE_TARGET_PREFIX}${target.id}`, `${target.loc}-later`]) {
        await db.pendingEdge.create({ data: { sourceId: (await nodeIn(other.memoryId, 'aiming')).id, targetId } });
      }
    },
  },
  {
    kind: 'NODE_EDGE_REMOVAL', table: 'node_edge_removals', key: 'id',
    plant: async (t, other) => {
      const node = await nodeIn(t.systemMemoryId, 'traced');
      await db.nodeEdgeRemoval.create({ data: {
        sourceId: node.id, memoryId: other.memoryId, edgeId: generateId(), edgeLoc: 'e', targetId: generateId(),
        targetMemoryId: other.memoryId, targetLoc: 'gone', reason: 'test',
      } });
    },
  },
  {
    kind: 'INCLUDE_REFERENCE', table: 'include_references', key: 'id',
    plant: async (t) => {
      const node = await nodeIn(t.systemMemoryId, 'includer');
      await db.includeReference.create({ data: { includerId: node.id, ordinal: 1, kind: 'loc', reference: 'x', metadataGeneration: 1 } });
    },
  },
  {
    kind: 'INCLUDE_SOURCE_COVERAGE', table: 'include_source_coverage', key: 'id',
    plant: async (t) => {
      const node = await nodeIn(t.systemMemoryId, 'covered');
      await db.includeSourceCoverage.create({ data: {
        includerId: node.id, sourceRevision: 1, sourceMemoryId: t.systemMemoryId, sourceLoc: node.loc, sourceContentFingerprint: 'f',
        sourceEncrypted: false, parserVersion: 1, metadataGeneration: 1, referenceCount: 0, state: 'COMPLETE_EMPTY',
      } });
    },
  },
  {
    kind: 'COMPILED_PROMPT_REVISION', table: 'compiled_prompt_revisions', key: "compiled_node_id || ':' || compiled_rev_no",
    plant: async (t) => {
      const node = await nodeIn(t.systemMemoryId, 'compiled');
      await db.compiledPromptRevision.create({ data: {
        compiledNodeId: node.id, compiledRevNo: 1, contentHash: 'a'.repeat(64), targetKind: 'AGENT', targetAgentId: t.id, provenance: {}, occurrenceCount: 0,
      } });
    },
  },
  {
    kind: 'CHAT_ROOT_COUNTER', table: 'chat_root_counters', key: 'chat_root_node_id',
    plant: async (t) => { await db.chatRootCounter.create({ data: { chatRootNodeId: (await nodeIn(t.systemMemoryId, 'chat')).id } }); },
  },
  {
    kind: 'CHAT_ROOT_ENGINE_STATE', table: 'chat_root_engine_states', key: 'chat_root_node_id',
    plant: async (t) => { await db.chatRootEngineState.create({ data: { chatRootNodeId: (await nodeIn(t.systemMemoryId, 'chat')).id, state: {} } }); },
  },
  {
    kind: 'CHAT_TURN', table: 'chat_turns', key: 'id',
    plant: async (t) => {
      const root = await nodeIn(t.systemMemoryId, 'chat');
      await db.chatTurn.create({ data: { id: generateId(), chatRootNodeId: root.id, userId: owner.id, kind: 'TURN', clientKey: 'k' } });
    },
  },
  {
    kind: 'SERVED_PROMPT', table: 'served_prompts', key: 'id',
    plant: async (t) => {
      const chat = await nodeIn(t.systemMemoryId, 'chat');
      await db.$executeRaw`INSERT INTO served_prompts
        (id, kind, chat_id, ordinal, agent_id, pointer_level, compiled_node_id, served_rev_seq, provenance_rev_seq, compiled_content_hash)
        VALUES (${generateId()}, 'CHAT', ${chat.id}, 1, ${t.id}, 'AGENT', ${chat.id}, 1, 1, ${'b'.repeat(64)})`;
    },
  },
  {
    kind: 'CHANNEL', table: 'channels', key: 'id',
    // One in the purged memory, and one a live memory holds whose chat root is a node of the purged memory.
    plant: async (t, other) => {
      await chatIn(t.systemMemoryId);
      await chatIn(other.memoryId, t.systemMemoryId);
    },
  },
  {
    kind: 'CHATBOT_VALUE', table: 'chatbot_values', key: 'id',
    // #6332 A1: a value about a person kept with the purged memory, and an App value narrowed to a channel that goes
    // (a live memory's channel whose chat root is in the purged memory); one on a channel that stays is not counted.
    plant: async (t, other) => {
      const app = await appInOrg();
      const gone = await chatIn(other.memoryId, t.systemMemoryId);
      const kept = await chatIn(other.memoryId);
      await db.chatbotValue.create({ data: {
        appId: app.id, scope: 'APP', memoryId: t.systemMemoryId, userId: owner.id, shared: false, key: 'kept-with', value: { v: 1 }, writtenByKind: 'AGENT',
      } });
      await db.chatbotValue.create({ data: { appId: app.id, scope: 'CHANNEL', channelId: gone.id, key: 'narrowed', value: { v: 2 }, writtenByKind: 'AGENT' } });
      await db.chatbotValue.create({ data: { appId: app.id, scope: 'CHANNEL', channelId: kept.id, key: 'stays', value: { v: 3 }, writtenByKind: 'AGENT' } });
    },
  },
  {
    kind: 'REGISTER_ENTRY', table: 'register_entries', key: 'id',
    // A live Agent's entry and an entry naming no Agent on a removed channel (FIT delta 3; Andi's LOCAL F2), and the
    // purged Agent's own entry (counted today).
    plant: async (t, other) => {
      const ch = await chatIn(t.systemMemoryId);
      const kept = await chatIn(other.memoryId);
      await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: other.agentId } });
      await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id } });
      await db.registerEntry.create({ data: { organizationId: org.id, channelId: kept.id, attendeeAgentId: t.id } });
    },
  },
  {
    kind: 'CHANNEL_READ_STATE', table: 'channel_read_states', key: 'id',
    plant: async (t, other) => {
      const app = await appInOrg();
      const ch = await chatIn(t.systemMemoryId);
      const kept = await chatIn(other.memoryId);
      await db.channelReadState.create({ data: { channelId: ch.id, agentId: other.agentId, appId: app.id } });
      await db.channelReadState.create({ data: { channelId: kept.id, agentId: t.id, appId: app.id } });
      // A worker's read state names no Agent (Andi's LOCAL F2).
      const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: other.agentId, name: 'Reader', slug: `reader-${++n}` } });
      await db.channelReadState.create({ data: { channelId: ch.id, workerId: worker.id } });
    },
  },
  {
    // #8885: a person's and a Worker's membership of a channel that goes; the same two on a channel that stays are not counted.
    kind: 'CHANNEL_MEMBER', table: 'channel_members', key: 'id',
    plant: async (t, other) => {
      const app = await appInOrg();
      const ch = await chatIn(t.systemMemoryId);
      const kept = await chatIn(other.memoryId);
      const person = await db.user.create({ data: { handle: `member-${++n}` } });
      const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: other.agentId, name: 'Member', slug: `member-${++n}` } });
      await db.channelMember.create({ data: { channelId: ch.id, userId: person.id } });
      await db.channelMember.create({ data: { channelId: ch.id, workerId: worker.id } });
      await db.channelMember.create({ data: { channelId: kept.id, userId: person.id } });
    },
  },
  {
    kind: 'NODE_ROLE_RULE', table: 'node_role_rules', key: 'id',
    plant: async (t) => {
      const cfg = await configOf(t.systemMemoryId);
      await db.nodeRoleRule.create({ data: { configId: cfg.id, role: 'spec' } });
    },
  },
  {
    kind: 'SCOPE_MEMORY', table: 'scope_memories', key: "scope_id || ':' || memory_id",
    // A scope of the purged Agent goes with it, and so does its link to a memory that stays.
    plant: async (t, other) => {
      const scope = await db.scope.create({ data: { name: 'own', agentId: t.id } });
      await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: other.memoryId, position: 0 } });
    },
  },
  {
    kind: 'NODE_EMBEDDING', table: 'node_embeddings', key: 'id',
    // Its memory column names a live memory; it goes with its node.
    plant: async (t, other) => {
      const node = await nodeIn(t.systemMemoryId, 'embedded');
      await db.nodeEmbedding.create({ data: { nodeId: node.id, memoryId: other.memoryId, kind: 'abstract', provider: 'local', model: 'm', dim: 3 } });
    },
  },
  // Kinds the report had before #6616, pinned here on the same oracle (the gate: "a count that the current behaviour
  // already covers is added as a pin").
  {
    kind: 'NODE', table: 'nodes', key: 'id',
    plant: async (t) => { await nodeIn(t.systemMemoryId, 'plain'); },
  },
  {
    kind: 'EDGE', with: ['INCOMING_EDGE'], table: 'edges', key: 'id',
    // One the purged memory owns, and one a live memory owns that ends at a node of the purged memory.
    plant: async (t, other) => {
      const [a, b] = [await nodeIn(t.systemMemoryId, 'from'), await nodeIn(t.systemMemoryId, 'to')];
      const outside = await nodeIn(other.memoryId, 'outside');
      await db.edge.create({ data: { id: generateId(), memoryId: t.systemMemoryId, sourceId: a.id, targetId: b.id, loc: `e-${a.loc}`, name: 'relates' } });
      await db.edge.create({ data: { id: generateId(), memoryId: other.memoryId, sourceId: outside.id, targetId: b.id, loc: `e-${outside.loc}`, name: 'relates' } });
    },
  },
  {
    kind: 'ASSET', table: 'assets', key: 'id',
    plant: async (t) => {
      const id = generateId();
      await db.asset.create({ data: { id, memoryId: t.systemMemoryId, filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${id}`, scanStatus: 'CLEAN' } });
    },
  },
  {
    kind: 'DELETED_MEMORY_SUBSCRIPTION', table: 'memory_subscriptions', key: 'id',
    plant: async (t) => { await db.memorySubscription.create({ data: { memoryId: t.systemMemoryId, organizationId: org.id, deletedAt: new Date() } }); },
  },
  {
    kind: 'MEMORY_MEMBER', table: 'memory_members', key: "memory_id || ':' || user_id",
    plant: async (t) => { await db.memoryMember.create({ data: { memoryId: t.systemMemoryId, userId: owner.id, role: 'owner' } }); },
  },
  {
    kind: 'MEMORY_LOG_ENTRY', table: 'memory_log', key: 'id',
    plant: async (t) => { await db.memoryLogEntry.create({ data: { memoryId: t.systemMemoryId, level: 'INFO', eventType: 'OTHER', message: 'm' } }); },
  },
  {
    kind: 'MEMORY_LICENSE', table: 'memory_licenses', key: 'id',
    plant: async (t) => {
      await db.memoryLicense.create({ data: {
        memoryId: t.systemMemoryId, licenseType: 'test', seats: 1, validFrom: new Date(), validUntil: new Date(Date.now() + 86_400_000), licenseKeys: [], terms: 't',
      } });
    },
  },
  {
    kind: 'MEMORY_CONFIG', table: 'memory_configs', key: 'id',
    plant: async (t) => { await configOf(t.systemMemoryId); },
  },
  {
    kind: 'MEMORY_CONFIG_DEFAULT_SKIP', table: 'memory_config_default_skips', key: 'id',
    plant: async (t) => { await db.memoryConfigDefaultSkip.create({ data: { memoryId: t.systemMemoryId, role: 'spec', field: 'abstract' } }); },
  },
  {
    kind: 'MEMORY_NODE_TOTAL', table: 'memory_node_totals', key: 'memory_id',
    plant: async (t) => {
      await db.memoryNodeTotal.upsert({ where: { memoryId: t.systemMemoryId }, create: { memoryId: t.systemMemoryId, liveNodes: 1n }, update: {} });
    },
  },
  {
    kind: 'GIT_MIRROR_OBLIGATION', table: 'git_mirror_obligations', key: "memory_id || ':' || node_id || ':' || kind || ':' || remove_loc || ':' || branch",
    plant: async (t) => {
      const node = await nodeIn(t.systemMemoryId, 'mirrored');
      await db.gitMirrorObligation.create({ data: { memoryId: t.systemMemoryId, nodeId: node.id, kind: 'WRITE', state: 'PENDING', errorClass: 'PENDING', attemptSeq: 1n } });
    },
  },
  {
    kind: 'NODE_EDGE_MARK', table: 'node_edge_marks', key: 'node_id',
    plant: async (t) => { await db.nodeEdgeMark.create({ data: { nodeId: (await nodeIn(t.systemMemoryId, 'marked')).id, seq: 1 } }); },
  },
  {
    kind: 'PRIVATE_QUESTION_HOLDER', table: 'private_question_holders', key: 'node_id',
    plant: async (t) => { await db.privateQuestionHolder.create({ data: { nodeId: (await nodeIn(t.systemMemoryId, 'asked')).id, holderUserId: 'u-9739' } }); },
  },
  {
    kind: 'AGENT_MEMORY_ITEM', table: 'agent_memory_items', key: 'id',
    plant: async (t, other) => { await db.agentMemoryItem.create({ data: { agentId: t.id, memoryId: other.memoryId, role: 'read' } }); },
  },
];

/**
 * A comment on a node of the memory, written as the comment path leaves it (the node, its meta and its one anchor edge,
 * together: the comment invariant is a deferred trigger checked at commit).
 */
async function commentIn(memoryId: string) {
  const target = await nodeIn(memoryId, 'commented');
  await db.$transaction(async (tx) => {
    const loc = `comments:c-${generateId().slice(-6).toLowerCase()}`;
    const comment = await tx.node.create({ data: { id: generateId(), memoryId, loc, name: 'c', nodeType: 'comment', content: 'a comment' } });
    await tx.commentMeta.create({ data: { nodeId: comment.id, targetNodeId: target.id, threadState: 'OPEN', authorKey: `u:${owner.id}` } });
    await tx.edge.create({ data: {
      id: generateId(), memoryId, sourceId: comment.id, targetId: target.id, loc: `${loc}:anchor`, name: 'comments_on',
      governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'd'.repeat(64),
    } });
  });
}

/** A node of the memory with an open signing request, and with `sign` a signature record on it. */
async function signedNode(memoryId: string, opts: { sign: boolean }) {
  const node = await nodeIn(memoryId, 'signed');
  const requestId = newSigningRequestId();
  const approvalHash = 'c'.repeat(64);
  await db.signingRequest.create({ data: {
    id: requestId, nodeId: node.id, revision: 1, approvalHash, payloadVersion: 'hadron-signature-v3',
    requesterUserId: owner.id, expiresAt: new Date(Date.now() + 3_600_000), state: 'open',
  } });
  if (!opts.sign) return;
  const passkeyId = await insertSoftPasskey(db, owner.id, softPasskey(), { rpId: RP });
  await db.nodeSignature.create({ data: {
    nodeId: node.id, signingRequestId: requestId, signerId: owner.id, passkeyCredentialId: passkeyId, revision: 1, approvalHash,
    payloadVersion: 'hadron-signature-v3', rpId: RP, authenticatorData: new Uint8Array([...sha(RP), 1, 0, 0, 0, 0]),
    clientDataJson: new Uint8Array(Buffer.from('{}')), signature: new Uint8Array(randomBytes(8)),
  } });
}

async function snapshot(c: Pick<Case, 'table' | 'key'>): Promise<Snapshot> {
  const rows = await db.$queryRawUnsafe<Array<{ k: string }>>(`SELECT (${c.key})::text AS k FROM ${c.table}`);
  return new Set(rows.map((r) => r.k));
}
const deletedBetween = (before: Snapshot, after: Snapshot) => [...before].filter((k) => !after.has(k)).length;

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(-6).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `purge6616-${s}.example` }, select: { id: true, urn: true } });
  owner = await db.user.create({ data: { id: generateId(), name: 'owner', handle: `own-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  orgAdmin = { db, userId: owner.id, roles: ['READER'], organizationId: org.id } as unknown as Context;
  const admin = await db.user.create({ data: { id: generateId(), name: 'pa', handle: `pa-${s}`, roles: ['ADMIN'] } });
  platformAdmin = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
});

describe('#6616 acceptance 1 and 2: each cascading row is reported with the count the apply deletes', () => {
  for (const c of CASES) {
    it(`${c.kind} (${c.table}): dry run, applied report and audit each name it with the deleted count`, async () => {
      const stays = await liveAgent();
      const t = await tombstone();
      await c.plant(t, { memoryId: stays.systemMemoryId!, agentId: stays.id });

      const dry = await purge([t.id]);
      expect(dry.targets[0].purgeable, JSON.stringify(dry.targets[0].blockers)).toBe(true);
      const before = await snapshot(c);
      const applied = await purge([t.id], true);
      const deleted = deletedBetween(before, await snapshot(c));
      expect(deleted).toBeGreaterThanOrEqual(1);

      const all = [c.kind, ...(c.with ?? [])];
      const sum = (targets: Array<{ removes?: Count[]; removed?: Count[] }>) => all.reduce((s, k) => s + total(targets, k), 0);
      expect(kinds(dry.targets[0].removes)[c.kind] ?? 0, 'dry run names the kind').toBeGreaterThanOrEqual(1);
      expect(sum(dry.targets), 'dry run').toBe(deleted);
      expect(sum(applied.targets), 'applied report').toBe(deleted);
      const audit = await db.agentPurgeAudit.findUniqueOrThrow({ where: { id: applied.auditId } });
      expect(sum(audit.removed as Array<{ removed: Count[] }>), 'audit').toBe(deleted);
    });
  }
});

describe('#6616 acceptance 3: a row two removed parents could claim is counted once per call', () => {
  it('two purged memories that point into each other: each kind sums to the rows deleted', async () => {
    const stays = await liveAgent();
    const a = await tombstone();
    const b = await tombstone();
    // Every case planted for both, plus rows that cross between the two purged memories.
    for (const c of CASES) {
      await c.plant(a, { memoryId: stays.systemMemoryId!, agentId: stays.id });
      await c.plant(b, { memoryId: stays.systemMemoryId!, agentId: stays.id });
    }
    const ch = await chatIn(b.systemMemoryId, a.systemMemoryId);
    await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: a.id } });
    await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: stays.id } });
    const app = await appInOrg();
    await db.channelReadState.create({ data: { channelId: ch.id, agentId: a.id, appId: app.id } });
    await db.channelReadState.create({ data: { channelId: ch.id, agentId: stays.id, appId: app.id } });
    const embedded = await nodeIn(a.systemMemoryId, 'cross-embedded');
    await db.nodeEmbedding.create({ data: { nodeId: embedded.id, memoryId: b.systemMemoryId, kind: 'abstract', provider: 'local', model: 'm', dim: 3 } });
    const scope = await db.scope.create({ data: { name: 'cross', agentId: a.id } });
    await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: b.systemMemoryId, position: 0 } });

    const dry = await purge([a.id, b.id]);
    expect(dry.targets.map((t: { purgeable: boolean }) => t.purgeable)).toEqual([true, true]);
    const before = await Promise.all(CASES.map((c) => snapshot(c)));
    const applied = await purge([a.id, b.id], true);
    for (const [i, c] of CASES.entries()) {
      const deleted = deletedBetween(before[i]!, await snapshot(c));
      const sum = (targets: Array<{ removes: Count[] }>) => [c.kind, ...(c.with ?? [])].reduce((s, k) => s + total(targets, k), 0);
      expect(sum(dry.targets), `${c.kind} dry run`).toBe(deleted);
      expect(sum(applied.targets), `${c.kind} applied`).toBe(deleted);
    }
  });
});

describe('#6616 acceptance 3: which target a shared row is counted with (Jerry\'s BLIND F4)', () => {
  it('each cross row is credited to the target the comments name, in the report and the audit', async () => {
    const stays = await liveAgent();
    const a = await tombstone();
    const b = await tombstone();
    const byTarget = async (apply?: boolean) => {
      const r = await purge([a.id, b.id], apply);
      return { r, a: kinds(r.targets[0].removes), b: kinds(r.targets[1].removes) };
    };
    const before = await byTarget();
    // A channel b holds whose chat root is in a: with its own memory (b). Two entries on it: a's own (with a) and a
    // live Agent's (with the channel's memory, b). An embedding of a's node whose memory column names b: with b. A
    // link from a's scope to b: with a.
    const ch = await chatIn(b.systemMemoryId, a.systemMemoryId);
    await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: a.id } });
    await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: stays.id } });
    const embedded = await nodeIn(a.systemMemoryId, 'cross-embedded');
    await db.nodeEmbedding.create({ data: { nodeId: embedded.id, memoryId: b.systemMemoryId, kind: 'abstract', provider: 'local', model: 'm', dim: 3 } });
    const scope = await db.scope.create({ data: { name: 'cross', agentId: a.id } });
    await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: b.systemMemoryId, position: 0 } });
    const delta = (after: Record<string, number>, was: Record<string, number>, k: string) => (after[k] ?? 0) - (was[k] ?? 0);
    const expected = { a: { CHANNEL: 0, REGISTER_ENTRY: 1, NODE_EMBEDDING: 0, SCOPE_MEMORY: 1 }, b: { CHANNEL: 1, REGISTER_ENTRY: 1, NODE_EMBEDDING: 1, SCOPE_MEMORY: 0 } };
    const credited = (x: { a: Record<string, number>; b: Record<string, number> }) => Object.fromEntries((['a', 'b'] as const).map((t) =>
      [t, Object.fromEntries(Object.keys(expected[t]).map((k) => [k, delta(x[t], before[t], k)]))]));
    const dry = await byTarget();
    expect(credited(dry)).toEqual(expected);
    const applied = await byTarget(true);
    expect(credited(applied)).toEqual(expected);
    const audit = await db.agentPurgeAudit.findUniqueOrThrow({ where: { id: applied.r.auditId } });
    const removed = audit.removed as Array<{ agentId: string; removed: Count[] }>;
    const fromAudit = { a: kinds(removed.find((e) => e.agentId === a.id)!.removed), b: kinds(removed.find((e) => e.agentId === b.id)!.removed) };
    expect(credited(fromAudit)).toEqual(expected);
  });
});

describe('#7218 (Andi LOCAL F3, Jerry BLIND A): a pending edge between two purged memories is counted once, with its source', () => {
  it('an edge from purged B to a node of purged A, by id and by stable key, is credited to B only', async () => {
    const a = await tombstone();
    const b = await tombstone();
    const aimed = await nodeIn(a.systemMemoryId, 'aimed-at');
    const sourceInB = await nodeIn(b.systemMemoryId, 'aiming');
    const rows = [aimed.id, `${PENDING_EDGE_STABLE_TARGET_PREFIX}${aimed.id}`];
    for (const targetId of rows) await db.pendingEdge.create({ data: { sourceId: sourceInB.id, targetId } });
    const pending = (r: { targets: Array<{ removes?: Count[]; removed?: Count[] }> }, i: number) =>
      kinds(r.targets[i]!.removes ?? r.targets[i]!.removed ?? []).PENDING_EDGE ?? 0;
    const before = await snapshot({ table: 'pending_edges', key: 'id' });

    const dry = await purge([a.id, b.id]);
    expect(dry.targets.map((t: { purgeable: boolean }) => t.purgeable)).toEqual([true, true]);
    expect([pending(dry, 0), pending(dry, 1)], 'dry run: credited to B (source), none to A').toEqual([0, rows.length]);
    const applied = await purge([a.id, b.id], true);
    expect([pending(applied, 0), pending(applied, 1)], 'applied report').toEqual([0, rows.length]);
    expect(deletedBetween(before, await snapshot({ table: 'pending_edges', key: 'id' })), 'rows deleted').toBe(rows.length);
    const audit = await db.agentPurgeAudit.findUniqueOrThrow({ where: { id: applied.auditId } });
    const removed = audit.removed as Array<{ agentId: string; removed: Count[] }>;
    expect(kinds(removed.find((e) => e.agentId === a.id)!.removed).PENDING_EDGE ?? 0, 'audit A').toBe(0);
    expect(kinds(removed.find((e) => e.agentId === b.id)!.removed).PENDING_EDGE ?? 0, 'audit B').toBe(rows.length);
  });
});

describe('#6616: a call with a refused target (Jerry\'s BLIND F1)', () => {
  it('a row left to the refused target is not lost: the apply refuses whole, and the purgeable target alone counts it', async () => {
    const a = await tombstone();
    const blocked = await liveAgent(); // live: refused (LIVE_AGENT)
    // A channel the refused Agent's memory holds, rooted in a's memory, with the refused Agent's own entry on it: both
    // are left to the refused target while it is in the call.
    const ch = await chatIn(blocked.systemMemoryId!, a.systemMemoryId);
    await db.registerEntry.create({ data: { organizationId: org.id, channelId: ch.id, attendeeAgentId: blocked.id } });
    for (const order of [[a.id, blocked.id], [blocked.id, a.id]]) {
      const dry = await purge(order);
      expect(dry.targets.map((t: { agentId: string; purgeable: boolean }) => t.agentId === a.id ? t.purgeable : !t.purgeable)).toEqual([true, true]);
      // #7218 (Jerry BLIND C): the refused target reports the channel and entry it holds, and the purgeable one none of
      // them: a row is counted once per call, with the target whose memory holds it, refused or not.
      const removesOf = (id: string) => kinds(dry.targets.find((t: { agentId: string }) => t.agentId === id).removes);
      expect(removesOf(blocked.id), 'refused target').toMatchObject({ CHANNEL: 1, REGISTER_ENTRY: 1 });
      expect([removesOf(a.id).CHANNEL ?? 0, removesOf(a.id).REGISTER_ENTRY ?? 0], 'purgeable target').toEqual([0, 0]);
      await expect(purge(order, true)).rejects.toMatchObject({ extensions: { code: 'AGENT_PURGE_REFUSED' } });
      expect(await db.channel.count({ where: { id: ch.id } }), 'nothing is removed').toBe(1);
      expect(await db.agentPurgeAudit.count()).toBe(0);
    }
    const alone = await purge([a.id]);
    expect(kinds(alone.targets[0].removes)).toMatchObject({ CHANNEL: 1, REGISTER_ENTRY: 1 });
    const applied = await purge([a.id], true);
    expect(kinds(applied.targets[0].removes)).toMatchObject({ CHANNEL: 1, REGISTER_ENTRY: 1 });
    expect(await db.channel.count({ where: { id: ch.id } })).toBe(0);
  });
});

describe('#6616 acceptance 4: no cascade key a purge reaches is unaccounted for', () => {
  it('every ON DELETE CASCADE key reachable from a purged memory or Agent is in AGENT_PURGE_CASCADE_KEYS, and no entry is stale', async () => {
    // The live catalog, so a key declared only in raw SQL (served_prompts_chat_fkey) is seen. Reachable: the key's
    // parent is `memories`, `scopes` or `agents`, or a table one such key empties, a self-referencing key included
    // (Jerry's BLIND F3). The Agent's own keys are #6630's table, so they are walked through but not listed here.
    const rows = await db.$queryRaw<Array<{ key: string }>>`
      WITH RECURSIVE fk AS (
        SELECT parent.relname::text AS parent, child.relname::text AS child,
          child.relname || '.' || (SELECT string_agg(a.attname, '+' ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS key
        FROM pg_constraint c
        JOIN pg_class child ON child.oid = c.conrelid
        JOIN pg_namespace cn ON cn.oid = child.relnamespace AND cn.nspname = current_schema()
        JOIN pg_class parent ON parent.oid = c.confrelid
        JOIN pg_namespace pn ON pn.oid = parent.relnamespace AND pn.nspname = current_schema()
        WHERE c.contype = 'f' AND c.confdeltype = 'c'
      ), reach(tbl) AS (
        SELECT unnest(ARRAY['memories', 'scopes', 'agents']) COLLATE "C"
        UNION
        SELECT fk.child FROM reach JOIN fk ON fk.parent = reach.tbl
      )
      SELECT DISTINCT fk.key FROM fk JOIN reach ON reach.tbl = fk.parent WHERE fk.parent <> 'agents'`;
    expect(Object.keys(AGENT_PURGE_CASCADE_KEYS).sort()).toEqual(rows.map((r) => r.key).sort());
  });

  it('every removal kind the registry names has a case in acceptance 1', () => {
    const removalKinds = new Set(Object.values(AGENT_PURGE_CASCADE_KEYS).filter((v) => !v.startsWith('blocker:')));
    const cased = new Set(CASES.flatMap((c) => [c.kind, ...(c.with ?? [])]));
    expect([...removalKinds].filter((k) => !cased.has(k))).toEqual([]);
  });
});
