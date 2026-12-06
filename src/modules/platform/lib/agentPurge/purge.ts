/**
 * #5839 — the platform-admin purge of deleted Agents (hrn:node:hadronmemory.com:specs:cor:dmo:010:04, "Purging a
 * deleted Agent", Decided: Holger, QBK = A). A purge permanently removes named soft-deleted Agents, with their own
 * soft-deleted system memories and the URN aliases that point at either, so that the URNs can be taken again.
 *
 * - The caller names each Agent (id or canonical URN); there is no filter. A dry run is the default.
 * - A target is refused when it is live, its system memory is live (the pair rule: both go or neither), or any row
 *   in {@link blockersOf} refers to it. An apply with any refused target is refused whole and removes nothing.
 * - A refusal names the kind of the blocking reference and its count, never the referencing row (who, what, where).
 * - Nothing that already protects a deleted Agent is bypassed: the Agent row goes through `deleteAgentTombstone`
 *   (createAgent's install-memory and Worker-casting protections) and the memory through `reclaimTombstonedMemory`
 *   (`assertNoMintedCorpusRemoval`: a minted spec corpus or a question). The hard-delete trace on the nodes that held
 *   edges into the removed memory is written as for any other hard delete (`recordEdgeRemovals`, ruling 0063).
 * - The audit row is written in the same transaction as the deletes.
 *
 * Authorization (platform admin) is the resolver's, judged before this runs.
 */
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { isId } from '../../../../shared/lib/entityRef/shape.js';
import { refHasUnstorableChars } from '../../../../shared/lib/entityRef/refNamesNothing.js';
import { assertFullyQualifiedUrn, normalizeUrnForLookup, parseUrnInput } from '../../../../shared/lib/urn.js';
import { recordEdgeRemovals } from '../../../core/lib/edgeRemovalTrace.js';
import { assertNoMintedCorpusRemoval, reclaimTombstonedMemory, SPEC_MINTED_PERMANENT } from '../../../specs/lib/mintedSpecPermanence.js';
import { QUESTION_FAMILY_WHERE } from '../questions/index.js';
import { deleteAgentTombstone } from '../agentTombstone.js';
import { writeAgentPurgeAudit, type AgentPurgeAuditEntry } from './audit.js';

/** The most Agents one call may name. */
export const AGENT_PURGE_MAX_REFS = 50;

/** How long one purge's transaction may run (a system memory can hold many nodes). */
const PURGE_TX_TIMEOUT_MS = 120_000;

export interface PurgeCount { kind: string; count: number }

export interface AgentPurgeTarget {
  ref: string;
  agentId: string | null;
  agentUrn: string | null;
  systemMemoryId: string | null;
  systemMemoryUrn: string | null;
  purgeable: boolean;
  blockers: PurgeCount[];
  removes: PurgeCount[];
}

export interface AgentPurgeReport {
  applied: boolean;
  auditId: string | null;
  targets: AgentPurgeTarget[];
  leftInPlace: string[];
  notes: string[];
}

/**
 * What a purge leaves as it is, stated in every report (the gate's decision on #5839, comment 7320319530): rows that
 * keep their own record with the Agent or memory column cleared by the foreign key, and plain id or URN columns that
 * have no foreign key.
 */
export const AGENT_PURGE_LEFT_IN_PLACE: readonly string[] = [
  'Ended sessions of the Agent or on its system memory keep their rows; the foreign key clears the Agent or memory.',
  'Soft-deleted personal and shared memories made under the Agent keep their rows; the foreign key clears the Agent.',
  'MCP session state naming the system memory keeps its row; the foreign key clears the memory.',
  'Plain id and URN columns with no foreign key are left as they are: attribution (nodes.created_by_agent_id, node_revisions.edited_by_agent_id, agent_tasks and agent_team_events actor columns, tickers), agents.cloned_from_agent_ref, agent_clone_audits, grants.agent_id and other history rows.',
  'URN aliases that point at the memory\'s nodes or edges are left as they are; they forward nowhere once their entity is gone.',
];

export const AGENT_PURGE_NOTES: readonly string[] = [
  'Asset bytes in the object store are not deleted with the Asset rows; the orphan sweep collects them (#889).',
];

const refused = (targets: AgentPurgeTarget[]) => new GraphQLError(
  'One or more of the named Agents cannot be purged; nothing was removed. A dry run lists each blocking reference by kind and count.',
  { extensions: { code: 'AGENT_PURGE_REFUSED', refused: targets.filter((t) => !t.purgeable).map((t) => ({ ref: t.ref, blockers: t.blockers })) } },
);

const badInput = (message: string) => new GraphQLError(message, { extensions: { code: 'BAD_USER_INPUT' } });

/** Validate the named refs: 1 to {@link AGENT_PURGE_MAX_REFS}, each a non-blank string. Duplicates are dropped. */
export function normalizePurgeRefs(refs: readonly string[]): string[] {
  if (refs.length === 0) throw badInput('Name at least one Agent to purge.');
  if (refs.length > AGENT_PURGE_MAX_REFS) throw badInput(`Name at most ${AGENT_PURGE_MAX_REFS} Agents in one purge.`);
  if (refs.some((r) => r.trim() === '')) throw badInput('An Agent ref must not be blank.');
  return [...new Set(refs)];
}

type AgentRow = { id: string; urn: string; deleted_at: Date | null; system_memory_id: string | null; extends_agent_id: string | null };
type MemoryRow = { id: string; urn: string; deleted_at: Date | null; class: string; app_id: string | null; is_install_memory: boolean };

/**
 * Find the Agent a ref names, deleted or not: an id, or a canonical URN. Never an old address (an alias or a legacy
 * URN): a purge removes exactly the row the caller named, never the entity an old address forwards to today.
 */
async function findNamedAgentId(tx: Prisma.TransactionClient, ref: string): Promise<string | null> {
  if (refHasUnstorableChars(ref)) return null;
  let where: { id: string } | { urn: string };
  if (isId(ref)) {
    where = { id: ref };
  } else {
    try {
      assertFullyQualifiedUrn(ref, 'agent');
    } catch {
      return null;
    }
    where = { urn: normalizeUrnForLookup(parseUrnInput(ref).value) };
  }
  const row = await tx.agent.findFirst({ where, select: { id: true } });
  return row?.id ?? null;
}

const nonZero = (counts: PurgeCount[]) => counts.filter((c) => c.count > 0);

/**
 * The live references that refuse a target, by kind (the issue's "What a purge removes, and what blocks it", confirmed
 * against the schema at this head). `inSet` and `memoriesInSet` are the Agents and system memories this same call
 * purges: a reference from one of them does not block, because it goes too.
 */
async function blockersOf(
  tx: Prisma.TransactionClient,
  agent: AgentRow,
  memory: MemoryRow | null,
  inSet: string[],
): Promise<PurgeCount[]> {
  const id = agent.id;
  const counts: PurgeCount[] = [
    { kind: 'LIVE_AGENT', count: agent.deleted_at === null ? 1 : 0 },
    // Restrict: a child based on the target blocks, live or soft-deleted, unless it is purged in the same call.
    { kind: 'BASE_OF_AGENT', count: await tx.agent.count({ where: { extendsAgentId: id, id: { notIn: inSet } } }) },
    // Restrict; no soft-delete column: any row blocks unless its parent is purged in the same call (Cascade).
    { kind: 'AGENT_IMPORT', count: await tx.agentImport.count({ where: { importedAgentId: id, parentAgentId: { notIn: inSet } } }) },
    { kind: 'WORKER', count: await tx.worker.count({ where: { agentId: id } }) },
    // An installation: uninstall is a hard delete, so any row is live.
    { kind: 'APP_INSTALL', count: await tx.appAgent.count({ where: { agentId: id } }) },
    { kind: 'AGENT_ORG_GRANT', count: await tx.agentOrgGrant.count({ where: { agentId: id, revokedAt: null } }) },
    // Any install memory, soft-deleted or not (createAgent's reclaim refusal; deleteAgentTombstone enforces it again).
    { kind: 'INSTALL_MEMORY', count: await tx.memory.count({ where: { installOfAgentId: id } }) },
    { kind: 'AGENT_MEMORY', count: await tx.memory.count({ where: { deletedAt: null, OR: [{ userMemoryOfAgentId: id }, { sharedMemoryOfAgentId: id }] } }) },
    { kind: 'OPEN_SESSION', count: await tx.session.count({ where: { agentId: id, endedAt: null } }) },
    // Run history is quota and billing evidence: any run refuses (the gate's decision, comment 7320319530).
    { kind: 'APP_RUN', count: await tx.appRun.count({ where: { agentId: id } }) },
    // No foreign key, found at this head: a live schedule or webhook still names the Agent.
    { kind: 'AGENT_SCHEDULE', count: await tx.agentSchedule.count({ where: { agentId: id, deletedAt: null } }) },
    { kind: 'AGENT_WEBHOOK', count: await tx.agentWebhook.count({ where: { agentId: id, deletedAt: null } }) },
  ];
  if (memory) {
    const memoryId = memory.id;
    counts.push(
      { kind: 'LIVE_SYSTEM_MEMORY', count: memory.deleted_at === null ? 1 : 0 },
      // An App's install memory is never part of a purge, and only a class='system' memory is an Agent's own.
      { kind: 'NOT_OWN_SYSTEM_MEMORY', count: memory.is_install_memory || memory.app_id !== null || memory.class !== 'system' ? 1 : 0 },
      { kind: 'SHARED_SYSTEM_MEMORY', count: await tx.agent.count({ where: { systemMemoryId: memoryId, id: { notIn: inSet } } }) },
      { kind: 'MEMORY_SUBSCRIPTION', count: await tx.memorySubscription.count({ where: { memoryId, deletedAt: null } }) },
      { kind: 'APP_MEMORY_LINK', count: await tx.appMemoryLink.count({ where: { memoryId } }) },
      { kind: 'MEMORY_SHARE', count: await tx.memoryShare.count({ where: { memoryId } }) },
      // A scope of a purged Agent goes with it (Cascade); any other scope's row blocks.
      { kind: 'SCOPE_MEMORY', count: await tx.scopeMemory.count({ where: { memoryId, scope: { OR: [{ agentId: null }, { agentId: { notIn: inSet } }] } } }) },
      { kind: 'AGENT_MEMORY_ITEM', count: await tx.agentMemoryItem.count({ where: { memoryId, agentId: { notIn: inSet } } }) },
      { kind: 'MEMORY_OPEN_SESSION', count: await tx.session.count({ where: { memoryId, endedAt: null } }) },
      { kind: 'MEMORY_WORKER', count: await tx.worker.count({ where: { memoryId } }) },
      ...await corpusBlockers(tx, memoryId),
    );
  }
  return nonZero(counts);
}

/**
 * The minted-corpus and question protections, judged THROUGH `assertNoMintedCorpusRemoval` (never re-derived), and
 * reported by kind and count: the guard's own message names spec locs, which a refusal here must not carry.
 */
async function corpusBlockers(tx: Prisma.TransactionClient, memoryId: string): Promise<PurgeCount[]> {
  try {
    await assertNoMintedCorpusRemoval(tx, memoryId, 'purge the deleted Agent whose system memory holds', { includeTombstones: true });
    return [];
  } catch (e) {
    if (!(e instanceof GraphQLError)) throw e;
    if (e.extensions?.code === SPEC_MINTED_PERMANENT) {
      return [{ kind: 'MINTED_SPEC_CORPUS', count: Number(e.extensions.count ?? 1) }];
    }
    if (e.extensions?.code === 'QUESTION_CONTAINED') {
      return [{ kind: 'QUESTION', count: Math.max(1, await tx.node.count({ where: { memoryId, ...QUESTION_FAMILY_WHERE } })) }];
    }
    throw e;
  }
}

/** The rows an apply removes with a target, by kind. */
async function removesOf(tx: Prisma.TransactionClient, agent: AgentRow, memory: MemoryRow | null): Promise<PurgeCount[]> {
  const agentId = agent.id;
  const counts: PurgeCount[] = [
    { kind: 'AGENT', count: 1 },
    { kind: 'AGENT_ALIAS', count: await tx.urnAlias.count({ where: { entityType: 'AGENT', entityId: agentId } }) },
    { kind: 'AGENT_MEMORY_ITEM', count: await tx.agentMemoryItem.count({ where: { agentId } }) },
    { kind: 'AI_SERVICE_CONFIG', count: await tx.aiServiceConfig.count({ where: { agentId } }) },
    { kind: 'MODEL_GROUP', count: await tx.modelGroup.count({ where: { agentId } }) },
    { kind: 'SCOPE', count: await tx.scope.count({ where: { agentId } }) },
    { kind: 'AGENT_TICKER_TEMPLATE', count: await tx.agentTickerTemplate.count({ where: { agentId } }) },
    { kind: 'AGENT_TICKER_SUBSCRIPTION', count: await tx.agentTickerSubscription.count({ where: { agentId } }) },
    { kind: 'AGENT_SUBSCRIPTION', count: await tx.agentSubscription.count({ where: { agentId } }) },
    { kind: 'APP_AGENT_CUSTOMIZATION', count: await tx.appAgentCustomization.count({ where: { agentId } }) },
    { kind: 'REGISTER_ENTRY', count: await tx.registerEntry.count({ where: { attendeeAgentId: agentId } }) },
    { kind: 'CHANNEL_READ_STATE', count: await tx.channelReadState.count({ where: { agentId } }) },
    { kind: 'AGENT_IMPORT_AS_PARENT', count: await tx.agentImport.count({ where: { parentAgentId: agentId } }) },
    { kind: 'REVOKED_AGENT_ORG_GRANT', count: await tx.agentOrgGrant.count({ where: { agentId, revokedAt: { not: null } } }) },
  ];
  if (memory) {
    const memoryId = memory.id;
    counts.push(
      { kind: 'SYSTEM_MEMORY', count: 1 },
      { kind: 'MEMORY_ALIAS', count: await tx.urnAlias.count({ where: { entityType: 'MEMORY', entityId: memoryId } }) },
      { kind: 'NODE', count: await tx.node.count({ where: { memoryId } }) },
      { kind: 'EDGE', count: await tx.edge.count({ where: { memoryId } }) },
      { kind: 'ASSET', count: await tx.asset.count({ where: { memoryId } }) },
      { kind: 'DELETED_MEMORY_SUBSCRIPTION', count: await tx.memorySubscription.count({ where: { memoryId, deletedAt: { not: null } } }) },
      { kind: 'MEMORY_MEMBER', count: await tx.memoryMember.count({ where: { memoryId } }) },
      { kind: 'MEMORY_LOG_ENTRY', count: await tx.memoryLogEntry.count({ where: { memoryId } }) },
      { kind: 'MEMORY_LICENSE', count: await tx.memoryLicense.count({ where: { memoryId } }) },
      { kind: 'CHANNEL', count: await tx.channel.count({ where: { memoryId } }) },
      { kind: 'MEMORY_CONFIG', count: await tx.memoryConfig.count({ where: { memoryId } }) },
      { kind: 'GIT_MIRROR_OBLIGATION', count: await tx.gitMirrorObligation.count({ where: { memoryId } }) },
    );
  }
  return nonZero(counts);
}

/**
 * Order the purged Agents so that each one goes before the Agents it references by a Restrict key (its base, the
 * Agents it imports): a child before its base. The references between them were judged non-blocking because both go.
 */
async function deleteOrder(tx: Prisma.TransactionClient, agents: AgentRow[]): Promise<AgentRow[]> {
  const ids = agents.map((a) => a.id);
  const imports = await tx.agentImport.findMany({ where: { parentAgentId: { in: ids }, importedAgentId: { in: ids } }, select: { parentAgentId: true, importedAgentId: true } });
  const refs = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]));
  for (const a of agents) if (a.extends_agent_id && refs.has(a.extends_agent_id) && a.extends_agent_id !== a.id) refs.get(a.id)!.add(a.extends_agent_id);
  for (const i of imports) if (i.parentAgentId !== i.importedAgentId) refs.get(i.parentAgentId)!.add(i.importedAgentId);
  const referencedBy = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const targets of refs.values()) for (const t of targets) referencedBy.set(t, referencedBy.get(t)! + 1);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const ready = ids.filter((id) => referencedBy.get(id) === 0);
  const order: AgentRow[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(byId.get(id)!);
    for (const t of refs.get(id)!) {
      referencedBy.set(t, referencedBy.get(t)! - 1);
      if (referencedBy.get(t) === 0) ready.push(t);
    }
  }
  if (order.length !== agents.length) {
    // A cycle among the named Agents (an import loop): no order lets the Restrict keys pass.
    throw new GraphQLError('The named Agents reference each other in a loop; purge them in separate calls.', { extensions: { code: 'AGENT_PURGE_REFUSED', refused: [] } });
  }
  return order;
}

/**
 * Plan, and when `apply` is set carry out, the purge of the named Agents. One transaction: the rows are locked
 * (system memories, then Agents, each in id order: the order `deleteAgent` takes them), judged under the locks, and on
 * an apply removed with the audit row. A dry run takes the same locks and writes nothing.
 */
export async function purgeDeletedAgents(
  db: PrismaClient,
  input: { refs: readonly string[]; apply: boolean; actorUserId: string },
): Promise<AgentPurgeReport> {
  const refs = normalizePurgeRefs(input.refs);
  return db.$transaction(async (tx) => {
    // Resolve every ref; two refs naming one Agent keep the first.
    const named: Array<{ ref: string; agentId: string | null }> = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const agentId = await findNamedAgentId(tx, ref);
      if (agentId !== null && seen.has(agentId)) continue;
      if (agentId !== null) seen.add(agentId);
      named.push({ ref, agentId });
    }
    const agentIds = [...seen].sort();

    // Lock: the system memories, then the Agents (deleteAgent's order: memory precedes Agent).
    const pre = agentIds.length === 0 ? [] : await tx.agent.findMany({ where: { id: { in: agentIds } }, select: { systemMemoryId: true } });
    const memoryIds = [...new Set(pre.map((a) => a.systemMemoryId).filter((m): m is string => m !== null))].sort();
    const memories = new Map<string, MemoryRow>();
    for (const id of memoryIds) {
      const [row] = await tx.$queryRaw<MemoryRow[]>`
        SELECT id, urn, deleted_at, class::text AS class, app_id, is_install_memory FROM memories WHERE id = ${id} FOR UPDATE`;
      if (row) memories.set(id, row);
    }
    const agents = new Map<string, AgentRow>();
    for (const id of agentIds) {
      const [row] = await tx.$queryRaw<AgentRow[]>`
        SELECT id, urn, deleted_at, system_memory_id, extends_agent_id FROM agents WHERE id = ${id} FOR UPDATE`;
      if (row) agents.set(id, row);
    }

    const inSet = [...agents.keys()];
    const targets: AgentPurgeTarget[] = [];
    for (const { ref, agentId } of named) {
      const agent = agentId ? agents.get(agentId) : undefined;
      if (!agent) {
        targets.push({ ref, agentId: null, agentUrn: null, systemMemoryId: null, systemMemoryUrn: null, purgeable: false, blockers: [{ kind: 'NOT_FOUND', count: 1 }], removes: [] });
        continue;
      }
      // A system memory changed between the unlocked read and the lock is not the one locked: refuse, don't guess.
      if (agent.system_memory_id !== null && !memoryIds.includes(agent.system_memory_id)) {
        throw new GraphQLError('An Agent changed while the purge was being planned; run it again.', { extensions: { code: 'CONFLICT' } });
      }
      const memory = agent.system_memory_id ? memories.get(agent.system_memory_id) ?? null : null;
      const blockers = await blockersOf(tx, agent, memory, inSet);
      targets.push({
        ref,
        agentId: agent.id,
        agentUrn: agent.urn,
        systemMemoryId: memory?.id ?? null,
        systemMemoryUrn: memory?.urn ?? null,
        purgeable: blockers.length === 0,
        blockers,
        removes: await removesOf(tx, agent, memory),
      });
    }

    const report: AgentPurgeReport = {
      applied: false,
      auditId: null,
      targets,
      leftInPlace: [...AGENT_PURGE_LEFT_IN_PLACE],
      notes: [...AGENT_PURGE_NOTES],
    };
    if (!input.apply) return report;
    if (targets.some((t) => !t.purgeable)) throw refused(targets);

    // Every refusal is judged; from here on, the removal. The trace first: the edges it records go with the memories.
    const purgedMemoryIds = targets.map((t) => t.systemMemoryId).filter((m): m is string => m !== null);
    await recordEdgeRemovals(tx, { memoryIds: purgedMemoryIds }, input.actorUserId);
    await tx.urnAlias.deleteMany({
      where: { OR: [{ entityType: 'AGENT', entityId: { in: inSet } }, { entityType: 'MEMORY', entityId: { in: purgedMemoryIds } }] },
    });
    for (const agent of await deleteOrder(tx, [...agents.values()])) {
      if (agent.system_memory_id && memories.has(agent.system_memory_id)) {
        // A system memory has no user (only personal and private memories do), so no reclaimer is named.
        if (!await reclaimTombstonedMemory(tx, agent.system_memory_id, [])) {
          throw new GraphQLError('A system memory could not be purged; nothing was removed.', { extensions: { code: 'AGENT_PURGE_REFUSED', refused: [] } });
        }
      }
      const outcome = await deleteAgentTombstone(tx, agent.id);
      if (outcome !== 'deleted') {
        const target = targets.find((t) => t.agentId === agent.id)!;
        target.purgeable = false;
        target.blockers = [{ kind: outcome === 'install_memory' ? 'INSTALL_MEMORY' : 'WORKER', count: 1 }];
        throw refused(targets);
      }
    }
    const removed: AgentPurgeAuditEntry[] = targets.map((t) => ({
      agentId: t.agentId!,
      agentUrn: t.agentUrn!,
      systemMemoryId: t.systemMemoryId,
      systemMemoryUrn: t.systemMemoryUrn,
      removed: t.removes,
    }));
    report.auditId = await writeAgentPurgeAudit(tx, { actorUserId: input.actorUserId, namedRefs: refs, removed });
    report.applied = true;
    return report;
  }, { timeout: PURGE_TX_TIMEOUT_MS, maxWait: 10_000 });
}
