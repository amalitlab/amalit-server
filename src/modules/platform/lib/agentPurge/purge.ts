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
 *   (`assertMemoryMayBeRemoved`, core's `beforeMemoryRemoved` ask: a memory that contains a question). The hard-delete trace on the nodes that held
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
import { countEdgeSetMarksOfMemory, deleteEdgeSetMarksOfMemories } from '../../../core/lib/edgeSetMark.js';
import { MEMORY_REMOVAL_OPS, assertMemoryMayBeRemoved, reclaimTombstonedMemory } from '../../../core/lib/memoryRemoval.js';
import { PENDING_EDGE_STABLE_TARGET_PREFIX, PendingEdgeCountRepairs } from '../../../core/lib/pendingEdgePromotion.js';
import { QUESTION_FAMILY_WHERE } from '../questions/index.js';
import { deleteAgentTombstone } from '../agentTombstone.js';
import { writeAgentPurgeAudit, type AgentPurgeAuditEntry } from './audit.js';
import { countChatbotValuesRemovedWith } from '../chatbotValues/store.js';

/** The most Agents one call may name. */
export const AGENT_PURGE_MAX_REFS = 50;

/** How long one purge's transaction may run (a system memory can hold many nodes). */
const PURGE_TX_TIMEOUT_MS = 120_000;

export interface PurgeCount { kind: string; count: number }

/**
 * Every kind a refused target can report. A union, so {@link AGENT_PURGE_SETNULL_KEYS} cannot name a kind
 * {@link blockersOf} does not emit, and `blockersOf` cannot emit one the registry's spelling does not know (#6626).
 */
export type PurgeBlockerKind =
  | 'NOT_FOUND' | 'BASE_CYCLE' | 'QUESTION'
  | 'LIVE_AGENT' | 'BASE_OF_AGENT' | 'AGENT_IMPORT' | 'WORKER' | 'APP_INSTALL' | 'AGENT_ORG_GRANT' | 'INSTALL_MEMORY'
  | 'AGENT_MEMORY' | 'OPEN_SESSION' | 'APP_RUN' | 'AGENT_SCHEDULE' | 'AGENT_WEBHOOK'
  | 'LIVE_SYSTEM_MEMORY' | 'NOT_OWN_SYSTEM_MEMORY' | 'SHARED_SYSTEM_MEMORY' | 'MEMORY_SUBSCRIPTION' | 'APP_MEMORY_LINK'
  | 'MEMORY_SHARE' | 'SCOPE_MEMORY' | 'AGENT_MEMORY_ITEM' | 'MEMORY_OPEN_SESSION' | 'MEMORY_WORKER'
  | 'AGENT_INDEX_REF' | 'APP_DEFAULT_CHANNEL' | 'ROLE_RULE_POINTER' | 'TEMPLATE_RULE_POINTER' | 'SCOPE_TRIGGER';

export interface BlockerCount { kind: PurgeBlockerKind; count: number }

export interface AgentPurgeTarget {
  ref: string;
  agentId: string | null;
  agentUrn: string | null;
  systemMemoryId: string | null;
  systemMemoryUrn: string | null;
  purgeable: boolean;
  blockers: BlockerCount[];
  removes: PurgeCount[];
  /**
   * #6626: the rows holding a pointer into this memory that an apply would clear through a `SetNull` key, because the
   * holder is not live (soft-deleted, or on a soft-deleted memory or template). Counted per holding row, not per
   * pointer, and filled for a refused target too. A live holder blocks instead. Counted once per call, with the first
   * target that names the memory, like `removes`.
   */
  clears: PurgeCount[];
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
  'Soft-deleted shared memories, and soft-deleted personal and private memories with no App, made under the Agent keep their rows; the foreign key clears the Agent. An App-scoped personal or private one refuses the purge (AGENT_MEMORY).',
  'MCP session state naming the system memory or one of the Agent\'s scopes keeps its row; the foreign key clears the memory or scope (it is a per-connection cache, resolved again on the next call).',
  'Usage events on a node of the purged memory keep their rows; the foreign key clears usage_events.node_id and the event keeps its memory and node address (#6626).',
  'Plain id and URN columns with no foreign key are left as they are: attribution (nodes.created_by_agent_id, node_revisions.edited_by_agent_id, agent_tasks and agent_team_events actor columns, tickers), agents.cloned_from_agent_ref, agent_clone_audits, grants.agent_id and other history rows.',
  'URN aliases that point at the memory\'s nodes or edges are left as they are; they forward nowhere once their entity is gone.',
  'An App naming the Agent as its main Agent keeps its row; the foreign key clears apps.main_agent_id, so the App has no main Agent (#8827).',
];

/** How a purge answers one `SetNull` key: a blocker kind, or history that keeps its row. */
export type PurgeKeyAnswer = 'left-in-place' | `blocker:${PurgeBlockerKind}`;

/**
 * #6626: every `ON DELETE SET NULL` foreign key into `nodes`, `channels`, `memories` or `agents`, and how a purge answers
 * it: `blocker:<KIND>` (a live holder refuses the target; a soft-deleted one is reported in `clears`) or `left-in-place`
 * (history that keeps its row, stated in {@link AGENT_PURGE_LEFT_IN_PLACE}). A purge that deletes a row through such a key
 * clears the column without a word, so a key missing here is a purge that can silently change live data: the guard test
 * (`resolvers.purgePointers6626.test.ts`) reads the live catalog and fails on any key not listed, or listed and gone.
 * Add the key here WITH its answer when a migration adds one. Exported only for that test.
 */
export const AGENT_PURGE_SETNULL_KEYS: Readonly<Record<string, PurgeKeyAnswer>> = {
  'agents.tasks_index_ref': 'blocker:AGENT_INDEX_REF',
  'agents.processes_index_ref': 'blocker:AGENT_INDEX_REF',
  'apps.default_channel_id': 'blocker:APP_DEFAULT_CHANNEL',
  'node_role_rules.author_task_id': 'blocker:ROLE_RULE_POINTER',
  'node_role_rules.validation_task_id': 'blocker:ROLE_RULE_POINTER',
  'node_role_rules.description_node_id': 'blocker:ROLE_RULE_POINTER',
  'memory_config_template_rules.author_task_id': 'blocker:TEMPLATE_RULE_POINTER',
  'memory_config_template_rules.validation_task_id': 'blocker:TEMPLATE_RULE_POINTER',
  'memory_config_template_rules.description_node_id': 'blocker:TEMPLATE_RULE_POINTER',
  // A scope cascades from its Agent; a trigger that carries it would read NULL (= app) once the scope is gone.
  'agent_schedules.scope_id': 'blocker:SCOPE_TRIGGER',
  'agent_webhooks.scope_id': 'blocker:SCOPE_TRIGGER',
  'memories.install_of_agent_id': 'blocker:INSTALL_MEMORY',
  'memories.shared_memory_of_agent_id': 'blocker:AGENT_MEMORY',
  'memories.user_memory_of_agent_id': 'blocker:AGENT_MEMORY',
  'sessions.agent_id': 'blocker:OPEN_SESSION',
  'sessions.memory_id': 'blocker:MEMORY_OPEN_SESSION',
  'workers.memory_id': 'blocker:MEMORY_WORKER',
  'mcp_session_state.memory_id': 'left-in-place',
  // Session state is a per-connection cache, not configuration: a cleared scope there means the next call resolves again.
  'mcp_session_state.scope_id': 'left-in-place',
  'usage_events.node_id': 'left-in-place',
  // #8827: an App whose main Agent is purged is left with none (QAFU); an installed Agent already refuses (APP_INSTALL).
  'apps.main_agent_id': 'left-in-place',
};

/** How a purge answers one `ON DELETE CASCADE` key: the `removes` kind that counts its rows, or a blocker kind. */
export type PurgeCascadeAnswer = string | `blocker:${PurgeBlockerKind}`;

/**
 * #6616: every `ON DELETE CASCADE` key a purge reaches from a removed system memory or from a purged Agent's scopes,
 * and how the report answers it: the `removes` kind that counts the rows it deletes (hrn:node:hadronmemory.com:specs:cor:dmo:010:04:
 * a run "reports what it would remove"), or `blocker:<KIND>` where any row refuses the target, so an apply never
 * deletes one. A row reachable through two keys (an edge's memory and its endpoints, a signature's node and its request)
 * is one row under one kind. A key missing here is a row a purge deletes without a word: the guard test
 * (`resolvers.purgeCascades6616.test.ts`) walks the live catalog from `memories`, `scopes` and `agents`, so a key declared only in raw
 * SQL is seen, and fails on any key not listed, or listed and gone; every kind named here has a case there. The
 * Agent's own keys are #6630's table (`agentFkDisposition.ts`). Exported only for that test.
 */
export const AGENT_PURGE_CASCADE_KEYS: Readonly<Record<string, PurgeCascadeAnswer>> = {
  // From the memory.
  'nodes.memory_id': 'NODE',
  'edges.memory_id': 'EDGE',
  'node_embeddings.memory_id': 'NODE_EMBEDDING',
  'assets.memory_id': 'ASSET',
  // A live subscription refuses (MEMORY_SUBSCRIPTION); a soft-deleted one is removed.
  'memory_subscriptions.memory_id': 'DELETED_MEMORY_SUBSCRIPTION',
  'memory_members.memory_id': 'MEMORY_MEMBER',
  'memory_log.memory_id': 'MEMORY_LOG_ENTRY',
  'memory_licenses.memory_id': 'MEMORY_LICENSE',
  'channels.memory_id': 'CHANNEL',
  // #6332 A1: a saved value kept with the memory, or narrowed to a removed channel, goes with it.
  'chatbot_values.memory_id': 'CHATBOT_VALUE',
  'memory_configs.memory_id': 'MEMORY_CONFIG',
  'memory_config_default_skips.memory_id': 'MEMORY_CONFIG_DEFAULT_SKIP',
  'memory_node_totals.memory_id': 'MEMORY_NODE_TOTAL',
  'git_mirror_obligations.memory_id': 'GIT_MIRROR_OBLIGATION',
  // Another Agent's item refuses (AGENT_MEMORY_ITEM blocker); a purged Agent's own item is counted with that Agent.
  'agent_memory_items.memory_id': 'AGENT_MEMORY_ITEM',
  'app_memory_links.memory_id': 'blocker:APP_MEMORY_LINK',
  'memory_shares.memory_id': 'blocker:MEMORY_SHARE',
  // Another scope's link refuses (SCOPE_MEMORY blocker); a purged Agent's own scope's link is counted with that Agent.
  'scope_memories.memory_id': 'SCOPE_MEMORY',
  // From a node of the memory.
  'edges.source_id': 'INCOMING_EDGE',
  'edges.target_id': 'INCOMING_EDGE',
  'node_embeddings.node_id': 'NODE_EMBEDDING',
  // Not here: `node_edge_marks` (#6592) has no foreign key since #6483; the purge deletes and counts it itself
  // (NODE_EDGE_MARK, `deleteEdgeSetMarksOfMemories`).
  'node_revisions.node_id': 'NODE_REVISION',
  'signing_requests.node_id': 'SIGNING_REQUEST',
  'node_signatures.node_id': 'NODE_SIGNATURE',
  'comment_meta.node_id': 'COMMENT_META',
  'comment_meta.target_node_id': 'COMMENT_META',
  'node_content_validation_reports.node_id': 'NODE_CONTENT_VALIDATION_REPORT',
  'private_question_holders.node_id': 'PRIVATE_QUESTION_HOLDER', // #9739 part 3
  // Also counted: rows aimed at a node of the memory, which the removal deletes explicitly (no key: #6474).
  'pending_edges.source_id': 'PENDING_EDGE',
  'node_edge_removals.source_id': 'NODE_EDGE_REMOVAL',
  'include_references.includer_id': 'INCLUDE_REFERENCE',
  'include_source_coverage.includer_id': 'INCLUDE_SOURCE_COVERAGE',
  'compiled_prompt_revisions.compiled_node_id': 'COMPILED_PROMPT_REVISION',
  'chat_root_counters.chat_root_node_id': 'CHAT_ROOT_COUNTER',
  'chat_root_engine_states.chat_root_node_id': 'CHAT_ROOT_ENGINE_STATE',
  'chat_turns.chat_root_node_id': 'CHAT_TURN',
  'channels.chat_root_node_id': 'CHANNEL',
  // Raw SQL only (prisma/served-prompt-invariants.sql); Holger's ruling on QLU (A): the record goes with the chat.
  'served_prompts.chat_id': 'SERVED_PROMPT',
  // One level further: a removed signing request, channel, memory config or scope.
  'node_signatures.signing_request_id': 'NODE_SIGNATURE',
  'register_entries.channel_id': 'REGISTER_ENTRY',
  'chatbot_values.channel_id': 'CHATBOT_VALUE',
  'channel_read_states.channel_id': 'CHANNEL_READ_STATE',
  'channel_members.channel_id': 'CHANNEL_MEMBER',
  'node_role_rules.config_id': 'NODE_ROLE_RULE',
  'scope_memories.scope_id': 'SCOPE_MEMORY',
  // Below a purged Agent's own keys (#6630's table): a run refuses the purge (APP_RUN), so none of these is ever reached.
  'manual_automation_pins.run_id': 'blocker:APP_RUN',
  'served_prompts.run_id+app_id+agent_id': 'blocker:APP_RUN',
  'webfetch_event_receipts.routed_run_id': 'blocker:APP_RUN',
  'webfetch_poll_bindings.source_run_id': 'blocker:APP_RUN',
};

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
async function findNamedAgent(tx: Prisma.TransactionClient, ref: string): Promise<{ id: string; namedUrn: string | null } | null> {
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
  return row ? { id: row.id, namedUrn: 'urn' in where ? where.urn : null } : null;
}

const changedWhilePlanning = () =>
  new GraphQLError('An Agent changed while the purge was being planned; run it again.', { extensions: { code: 'CONFLICT' } });

const nonZero = <T extends { count: number }>(counts: T[]): T[] => counts.filter((c) => c.count > 0);

/**
 * The live references that refuse a target, by kind (the issue's "What a purge removes, and what blocks it", confirmed
 * against the schema at this head). `inSet` holds the Agents this same call purges: a reference from one of them does
 * not block, because it goes too.
 */
async function blockersOf(
  tx: Prisma.TransactionClient,
  agent: AgentRow,
  memory: MemoryRow | null,
  inSet: string[],
  pointerBlockers: BlockerCount[],
  scopeTriggerBlockers: BlockerCount[],
): Promise<BlockerCount[]> {
  const id = agent.id;
  const counts: BlockerCount[] = [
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
    // A live memory made under the Agent blocks. So does an App-scoped personal or private one even when soft-deleted:
    // the foreign key would clear its Agent, which chk_memory_personal_agent_id forbids (#6449, security P2-1).
    { kind: 'AGENT_MEMORY', count: await tx.memory.count({ where: { OR: [
      { deletedAt: null, OR: [{ userMemoryOfAgentId: id }, { sharedMemoryOfAgentId: id }] },
      { userMemoryOfAgentId: id, appId: { not: null }, class: { in: ['personal', 'private'] } },
    ] } }) },
    { kind: 'OPEN_SESSION', count: await tx.session.count({ where: { agentId: id, endedAt: null } }) },
    // Run history is quota and billing evidence: any run refuses (the gate's decision, comment 7320319530).
    { kind: 'APP_RUN', count: await tx.appRun.count({ where: { agentId: id } }) },
    // No foreign key, found at this head: a live schedule or webhook still names the Agent.
    { kind: 'AGENT_SCHEDULE', count: await tx.agentSchedule.count({ where: { agentId: id, deletedAt: null } }) },
    { kind: 'AGENT_WEBHOOK', count: await tx.agentWebhook.count({ where: { agentId: id, deletedAt: null } }) },
    // The Agent's own scopes, whether or not it has a system memory (#6626).
    ...scopeTriggerBlockers,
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
      ...pointerBlockers,
      ...await corpusBlockers(tx, memoryId),
    );
  }
  return nonZero(counts);
}

/** The three node pointers of a role rule or a template rule: a pointer into the memory is any one of them. */
const rulePointsInto = (memoryId: string) => ({
  OR: [{ authorTask: { memoryId } }, { validationTask: { memoryId } }, { descriptionNode: { memoryId } }],
});

/**
 * #6626: the rows OUTSIDE the purge that point into one system memory through a `SetNull` key, split by whether the holder
 * is live (the ruling's test: "live data still refers to it"; {@link AGENT_PURGE_SETNULL_KEYS}). A live holder is
 * configuration and blocks (`live`); every other holder has its pointer cleared by the apply and the report says so
 * (`cleared`: soft-deleted, or on a soft-deleted memory or template). `cleared` is the exact complement of `live` within
 * the holders this call does not remove, so a holder that matches neither cannot exist: a column that later becomes
 * nullable falls into `cleared`, never through. A holder this same call removes is neither (`inSet` for Agents,
 * `purgedMemoryIds` for rules on a removed memory's config).
 */
async function pointersInto(
  tx: Prisma.TransactionClient,
  memoryId: string,
  inSet: string[],
  purgedMemoryIds: string[],
): Promise<{ live: BlockerCount[]; cleared: PurgeCount[] }> {
  /**
   * Count the holders not removed by this call (`removed`) that satisfy `liveWhere`, and the rest of them. The two
   * counts are an exact partition of `holders` minus `removed`: nothing can match neither.
   */
  async function split<W>(count: (where: W) => Promise<number>, holders: W, removed: W | null, liveWhere: W): Promise<{ live: number; cleared: number }> {
    const kept = removed ? [holders, { NOT: removed }] : [holders];
    return {
      live: await count({ AND: [...kept, liveWhere] } as W),
      cleared: await count({ AND: [...kept, { NOT: liveWhere }] } as W),
    };
  }
  const agents = await split((where: Prisma.AgentWhereInput) => tx.agent.count({ where }),
    { OR: [{ tasksIndex: { memoryId } }, { processesIndex: { memoryId } }] }, { id: { in: inSet } }, { deletedAt: null });
  const apps = await split((where: Prisma.AppWhereInput) => tx.app.count({ where }),
    { defaultChannel: { memoryId } }, null, { deletedAt: null });
  const roleRules = await split((where: Prisma.NodeRoleRuleWhereInput) => tx.nodeRoleRule.count({ where }),
    rulePointsInto(memoryId), { config: { memoryId: { in: purgedMemoryIds } } }, { config: { memory: { deletedAt: null } } });
  const templateRules = await split((where: Prisma.MemoryConfigTemplateRuleWhereInput) => tx.memoryConfigTemplateRule.count({ where }),
    rulePointsInto(memoryId), null, { template: { deletedAt: null } });
  return {
    live: nonZero<BlockerCount>([
      { kind: 'AGENT_INDEX_REF', count: agents.live },
      { kind: 'APP_DEFAULT_CHANNEL', count: apps.live },
      { kind: 'ROLE_RULE_POINTER', count: roleRules.live },
      { kind: 'TEMPLATE_RULE_POINTER', count: templateRules.live },
    ]),
    cleared: nonZero([
      { kind: 'AGENT_INDEX_REF', count: agents.cleared },
      { kind: 'APP_DEFAULT_CHANNEL', count: apps.cleared },
      { kind: 'ROLE_RULE_POINTER', count: roleRules.cleared },
      { kind: 'TEMPLATE_RULE_POINTER', count: templateRules.cleared },
    ]),
  };
}

/**
 * #6626: the schedules and webhooks that carry one of the target Agent's scopes. A scope cascades from its Agent and a
 * trigger's `scopeId` is `SetNull`, where NULL reads as `app`: a purge would silently widen a live trigger's reach. A
 * live trigger is configuration and blocks (`live`); a soft-deleted one is cleared and reported (`cleared`). Judged per
 * Agent, not per memory, so it holds for an Agent with no system memory. A trigger's own Agent is not removed with it
 * (`agent_id` has no foreign key), so a trigger of an Agent this call purges is judged like any other: counted under
 * `cleared` when soft-deleted, and a live one is reported here as well as under AGENT_SCHEDULE / AGENT_WEBHOOK.
 */
async function scopeTriggersOf(tx: Prisma.TransactionClient, agentId: string): Promise<{ live: BlockerCount[]; cleared: PurgeCount[] }> {
  const scopeIds = (await tx.scope.findMany({ where: { agentId }, select: { id: true } })).map((r) => r.id);
  if (scopeIds.length === 0) return { live: [], cleared: [] };
  const live = await tx.agentSchedule.count({ where: { scopeId: { in: scopeIds }, deletedAt: null } })
    + await tx.agentWebhook.count({ where: { scopeId: { in: scopeIds }, deletedAt: null } });
  const cleared = await tx.agentSchedule.count({ where: { scopeId: { in: scopeIds }, NOT: { deletedAt: null } } })
    + await tx.agentWebhook.count({ where: { scopeId: { in: scopeIds }, NOT: { deletedAt: null } } });
  return { live: nonZero<BlockerCount>([{ kind: 'SCOPE_TRIGGER', count: live }]), cleared: nonZero([{ kind: 'SCOPE_TRIGGER', count: cleared }]) };
}

/**
 * The memory-removal protections, judged THROUGH `assertMemoryMayBeRemoved` (core's `beforeMemoryRemoved` ask, never
 * re-derived), and reported by kind and count. Today the only holder is `platform`'s question rule; any other refusal
 * a module above raises is rethrown, so a new holder fails the purge loudly instead of being read as "nothing holds it".
 */
async function corpusBlockers(tx: Prisma.TransactionClient, memoryId: string): Promise<BlockerCount[]> {
  try {
    await assertMemoryMayBeRemoved(tx, memoryId, MEMORY_REMOVAL_OPS.purgeDeletedAgent);
    return [];
  } catch (e) {
    if (!(e instanceof GraphQLError)) throw e;
    if (e.extensions?.code === 'QUESTION_CONTAINED') {
      return [{ kind: 'QUESTION', count: Math.max(1, await tx.node.count({ where: { memoryId, ...QUESTION_FAMILY_WHERE } })) }];
    }
    throw e;
  }
}

/**
 * #6616: the `pending_edges` rows a removal of the memory deletes: those whose source node is in it (the cascade), and
 * those another memory holds that are aimed at one of its nodes by id or by the stable `@node-id:` key, which
 * `reclaimTombstonedMemory` deletes explicitly (`deletePendingEdgesTargetingMemory`, #6474). Loc-keyed rows wait for an
 * address and are left. A row whose source memory is also removed is counted there, so each row once per call.
 */
async function pendingEdgesGoingWith(tx: Prisma.TransactionClient, memoryId: string, purgedMemoryIds: string[]): Promise<number> {
  // #7218: two counts with disjoint conditions, not one with an OR across the joined source node and `target_id`: that
  // OR made the planner read all of `pending_edges` and `nodes` (EXPLAIN on 1M rows each: two parallel seq scans, ~390 ms).
  // Each half reaches its rows by an index: the cascade through `nodes_memory_id_idx` and the unique `(source_id,
  // target_id)`, the aimed-at rows through `pending_edges_target_id_idx`. They cannot overlap: a row of the second has
  // its source outside every purged memory, a row of the first inside this one.
  const [cascade] = await tx.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pending_edges p JOIN nodes s ON s.id = p.source_id WHERE s.memory_id = ${memoryId}`;
  const [aimed] = await tx.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pending_edges p JOIN nodes s ON s.id = p.source_id
    WHERE s.memory_id <> ALL(${purgedMemoryIds}::text[]) AND p.target_id IN (
      SELECT t.id FROM nodes t WHERE t.memory_id = ${memoryId}
      UNION ALL
      SELECT ${PENDING_EDGE_STABLE_TARGET_PREFIX} || t.id FROM nodes t WHERE t.memory_id = ${memoryId})`;
  return (cascade?.n ?? 0) + (aimed?.n ?? 0);
}

/**
 * #6616: the `served_prompts` rows of the chats whose chat node is in the memory. Their foreign key
 * (`served_prompts_chat_fkey`) lives in `prisma/served-prompt-invariants.sql` only, so Prisma has no relation to count
 * through.
 */
async function servedPromptsOfChatsIn(tx: Prisma.TransactionClient, memoryId: string): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM served_prompts sp JOIN nodes n ON n.id = sp.chat_id WHERE n.memory_id = ${memoryId}`;
  return row?.n ?? 0;
}

/**
 * The rows an apply removes with a target, by kind. `memory` is null when the target has no system memory, or when an
 * earlier target of the same call names the same memory and already carries its counts: each row is counted once per
 * call. `purgedMemoryIds` are every system memory the call removes.
 */
async function removesOf(
  tx: Prisma.TransactionClient,
  agent: AgentRow,
  memory: MemoryRow | null,
  purgedMemoryIds: string[],
  inSet: string[],
): Promise<PurgeCount[]> {
  const agentId = agent.id;
  // #6616: a channel goes with its memory, and with its chat root node when that node's memory is removed. Counted with
  // its own memory when that one is removed, else with its root's, so once per call. Null when no memory is counted here.
  const removedChannelsWhere: Prisma.ChannelWhereInput | null = memory === null ? null : {
    OR: [{ memoryId: memory.id }, { chatRoot: { memoryId: memory.id }, memoryId: { notIn: purgedMemoryIds } }],
  };
  // #6616: a register entry or read state goes with its Agent and with its channel. One of a purged Agent is counted
  // with that Agent; one of a removed channel whose Agent stays (or that names none) with the channel's memory. `inSet`
  // and `purgedMemoryIds` hold every target of the call, refused or not: an apply with any refused target removes
  // nothing, so a row left to another target is counted where an apply of the whole call would delete it.
  const agentRegisterEntries: Prisma.RegisterEntryWhereInput = { attendeeAgentId: agentId };
  const agentReadStates: Prisma.ChannelReadStateWhereInput = { agentId };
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
    { kind: 'REGISTER_ENTRY', count: await tx.registerEntry.count({ where: removedChannelsWhere === null ? agentRegisterEntries : { OR: [
      agentRegisterEntries,
      { channel: removedChannelsWhere, OR: [{ attendeeAgentId: null }, { attendeeAgentId: { notIn: inSet } }] },
    ] } }) },
    { kind: 'CHANNEL_READ_STATE', count: await tx.channelReadState.count({ where: removedChannelsWhere === null ? agentReadStates : { OR: [
      agentReadStates,
      { channel: removedChannelsWhere, OR: [{ agentId: null }, { agentId: { notIn: inSet } }] },
    ] } }) },
    // #8885: a member row goes with its Channel (a Worker's or a person's), whichever participant it names.
    { kind: 'CHANNEL_MEMBER', count: removedChannelsWhere === null ? 0 : await tx.channelMember.count({ where: { channel: removedChannelsWhere } }) },
    // #6616: the links of the Agent's own scopes, whichever memory they name (a scope cascades from its Agent). A link
    // from any other scope to the purged memory blocks (SCOPE_MEMORY under blockers), so none is counted twice.
    { kind: 'SCOPE_MEMORY', count: await tx.scopeMemory.count({ where: { scope: { agentId } } }) },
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
      // #6592: a removed node's edge-write marker is one row, removed with it (`deleteEdgeSetMarksOfMemories` below).
      { kind: 'NODE_EDGE_MARK', count: await countEdgeSetMarksOfMemory(tx, memoryId) },
      // An edge another memory owns goes too when an endpoint is in a removed memory (the node's foreign key cascades).
      // Counted with its target's memory when that one is removed, else with its source's, so once per call.
      { kind: 'INCOMING_EDGE', count: await tx.edge.count({ where: {
        memoryId: { notIn: purgedMemoryIds },
        OR: [
          { target: { memoryId } },
          { source: { memoryId }, target: { memoryId: { notIn: purgedMemoryIds } } },
        ],
      } }) },
      // #6616: an embedding goes with its memory column and with its node; counted with its own memory when that one is
      // removed, else with its node's.
      { kind: 'NODE_EMBEDDING', count: await tx.nodeEmbedding.count({ where: { OR: [
        { memoryId }, { node: { memoryId }, memoryId: { notIn: purgedMemoryIds } },
      ] } }) },
      { kind: 'ASSET', count: await tx.asset.count({ where: { memoryId } }) },
      { kind: 'DELETED_MEMORY_SUBSCRIPTION', count: await tx.memorySubscription.count({ where: { memoryId, deletedAt: { not: null } } }) },
      { kind: 'MEMORY_MEMBER', count: await tx.memoryMember.count({ where: { memoryId } }) },
      { kind: 'MEMORY_LOG_ENTRY', count: await tx.memoryLogEntry.count({ where: { memoryId } }) },
      { kind: 'MEMORY_LICENSE', count: await tx.memoryLicense.count({ where: { memoryId } }) },
      { kind: 'CHANNEL', count: await tx.channel.count({ where: removedChannelsWhere! }) },
      // #6332 A1: a saved value of the chatbot goes with the memory it is kept with, and with a removed channel it is
      // narrowed to; counted through the values' only door.
      { kind: 'CHATBOT_VALUE', count: await countChatbotValuesRemovedWith(tx, { memoryId, removedChannels: removedChannelsWhere!, purgedMemoryIds }) },
      { kind: 'MEMORY_CONFIG', count: await tx.memoryConfig.count({ where: { memoryId } }) },
      { kind: 'MEMORY_CONFIG_DEFAULT_SKIP', count: await tx.memoryConfigDefaultSkip.count({ where: { memoryId } }) },
      { kind: 'MEMORY_NODE_TOTAL', count: await tx.memoryNodeTotal.count({ where: { memoryId } }) },
      { kind: 'GIT_MIRROR_OBLIGATION', count: await tx.gitMirrorObligation.count({ where: { memoryId } }) },
      // #6616: what cascades from a node of the memory, counted through the node (never through a row's own memory
      // column, which can name an earlier memory after a move).
      { kind: 'NODE_REVISION', count: await tx.nodeRevision.count({ where: { node: { memoryId } } }) },
      { kind: 'SIGNING_REQUEST', count: await tx.signingRequest.count({ where: { node: { memoryId } } }) },
      // A signature's node is its request's (node_signature_guard), so the node alone finds it.
      { kind: 'NODE_SIGNATURE', count: await tx.nodeSignature.count({ where: { node: { memoryId } } }) },
      // A comment is always in its target's memory (hadron_check_comment_node), so its own node finds it.
      { kind: 'COMMENT_META', count: await tx.commentMeta.count({ where: { node: { memoryId } } }) },
      { kind: 'NODE_CONTENT_VALIDATION_REPORT', count: await tx.nodeContentValidationReport.count({ where: { node: { memoryId } } }) },
      { kind: 'PRIVATE_QUESTION_HOLDER', count: await tx.privateQuestionHolder.count({ where: { node: { memoryId } } }) },
      { kind: 'PENDING_EDGE', count: await pendingEdgesGoingWith(tx, memoryId, purgedMemoryIds) },
      { kind: 'NODE_EDGE_REMOVAL', count: await tx.nodeEdgeRemoval.count({ where: { source: { memoryId } } }) },
      { kind: 'INCLUDE_REFERENCE', count: await tx.includeReference.count({ where: { includer: { memoryId } } }) },
      { kind: 'INCLUDE_SOURCE_COVERAGE', count: await tx.includeSourceCoverage.count({ where: { includer: { memoryId } } }) },
      { kind: 'COMPILED_PROMPT_REVISION', count: await tx.compiledPromptRevision.count({ where: { compiledNode: { memoryId } } }) },
      { kind: 'CHAT_ROOT_COUNTER', count: await tx.chatRootCounter.count({ where: { chatRoot: { memoryId } } }) },
      { kind: 'CHAT_ROOT_ENGINE_STATE', count: await tx.chatRootEngineState.count({ where: { chatRoot: { memoryId } } }) },
      { kind: 'CHAT_TURN', count: await tx.chatTurn.count({ where: { chatRoot: { memoryId } } }) },
      // A chat's record of what its AI was given goes with the chat node (served_prompts_chat_fkey, raw SQL only;
      // Holger's ruling on QLU, A: "the record goes with the chat, and a purge reports how many it removed").
      { kind: 'SERVED_PROMPT', count: await servedPromptsOfChatsIn(tx, memoryId) },
      { kind: 'NODE_ROLE_RULE', count: await tx.nodeRoleRule.count({ where: { config: { memoryId } } }) },
    );
  }
  return nonZero(counts);
}

/**
 * Order the purged Agents so that each one goes before its base (a Restrict key): a child before its base. The
 * reference between them was judged non-blocking because both go. Imports between the named Agents are not ordered:
 * an apply removes those rows before any Agent (they go with their parent anyway), so an import loop among the named
 * Agents is no obstacle. A base cycle cannot be stored (`agent_base_guard`, prisma/agent-base-invariants.sql); the
 * planner checks the order anyway, so a dry run and an apply give the same answer.
 */
function deleteOrder(agents: AgentRow[]): { order: AgentRow[]; heldByCycle: Set<string> } {
  const ids = agents.map((a) => a.id);
  const refs = new Map<string, Set<string>>(ids.map((id) => [id, new Set<string>()]));
  for (const a of agents) if (a.extends_agent_id && refs.has(a.extends_agent_id) && a.extends_agent_id !== a.id) refs.get(a.id)!.add(a.extends_agent_id);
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
  // What no order reaches: the members of a loop. An Agent that extends a member is placed (a child goes before its
  // base); an Agent has one base, so no member waits on anything outside the loop.
  const placed = new Set(order.map((a) => a.id));
  return { order, heldByCycle: new Set(ids.filter((id) => !placed.has(id))) };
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
  // #6474: each purged system memory takes the pending rows in other memories aimed at its nodes; reconciled after commit.
  const pendingEdgeRepairs = new PendingEdgeCountRepairs();
  const purged = await db.$transaction(async (tx) => {
    // Resolve every ref; two refs naming one Agent keep the first. Every URN that named an Agent is kept, the dropped
    // duplicate's too, so each is checked against the locked row below (#6449 second blind delta, F1).
    const named: Array<{ ref: string; agentId: string | null }> = [];
    const namedUrnsOf = new Map<string, Set<string>>();
    for (const ref of refs) {
      const found = await findNamedAgent(tx, ref);
      if (found !== null) {
        const first = !namedUrnsOf.has(found.id);
        if (first) namedUrnsOf.set(found.id, new Set<string>());
        if (found.namedUrn !== null) namedUrnsOf.get(found.id)!.add(found.namedUrn);
        if (!first) continue;
      }
      named.push({ ref, agentId: found?.id ?? null });
    }
    const agentIds = [...namedUrnsOf.keys()].sort();

    // Lock: the system memories, then the Agents (deleteAgent's order: memory precedes Agent).
    const pre = agentIds.length === 0 ? [] : await tx.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, systemMemoryId: true } });
    const preMemoryOf = new Map(pre.map((a) => [a.id, a.systemMemoryId]));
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
      if (!row) continue;
      // The memory locked for an Agent is the one its unlocked read named. A pointer changed before the Agent's lock
      // (to null, to another memory, locked or not) means the plan is stale: refuse, don't guess (#6449 blind delta F1).
      if (row.system_memory_id !== (preMemoryOf.get(id) ?? null)) throw changedWhilePlanning();
      agents.set(id, row);
    }

    const inSet = [...agents.keys()];
    // The memories removed are exactly those the locked Agents name (and that exist): never one only the unlocked
    // read named, such as the memory of an Agent that was gone by the time of its lock.
    const purgedMemoryIds = [...new Set([...agents.values()].map((a) => a.system_memory_id)
      .filter((m): m is string => m !== null && memories.has(m)))].sort();
    // A system memory two named Agents share is removed once, and its rows are counted with the first that names it.
    const memoryCounted = new Set<string>();
    const targets: AgentPurgeTarget[] = [];
    for (const { ref, agentId } of named) {
      const agent = agentId ? agents.get(agentId) : undefined;
      if (!agent) {
        targets.push({ ref, agentId: null, agentUrn: null, systemMemoryId: null, systemMemoryUrn: null, purgeable: false, blockers: [{ kind: 'NOT_FOUND', count: 1 }], removes: [], clears: [] });
        continue;
      }
      // A purge removes only the row the caller named. A URN that is no longer the row's canonical URN once it is
      // locked (a rename between the lookup and the lock) has become an old address: refuse, don't guess.
      for (const urn of namedUrnsOf.get(agent.id)!) if (agent.urn !== urn) throw changedWhilePlanning();
      const memory = agent.system_memory_id ? memories.get(agent.system_memory_id) ?? null : null;
      // Judged for every target that names the memory (a shared memory blocks each of them); only the report's `clears`
      // is counted once per memory.
      const pointers = memory ? await pointersInto(tx, memory.id, inSet, purgedMemoryIds) : null;
      const scopeTriggers = await scopeTriggersOf(tx, agent.id);
      const blockers = await blockersOf(tx, agent, memory, inSet, pointers?.live ?? [], scopeTriggers.live);
      const memoryNotYetCounted = memory !== null && !memoryCounted.has(memory.id);
      targets.push({
        ref,
        agentId: agent.id,
        agentUrn: agent.urn,
        systemMemoryId: memory?.id ?? null,
        systemMemoryUrn: memory?.urn ?? null,
        purgeable: blockers.length === 0,
        blockers,
        removes: await removesOf(tx, agent, memoryNotYetCounted ? memory : null, purgedMemoryIds, inSet),
        // The memory's holders once per call; the Agent's own scopes belong to this target alone.
        clears: [...(memoryNotYetCounted && pointers ? pointers.cleared : []), ...scopeTriggers.cleared],
      });
      if (memory) memoryCounted.add(memory.id);
    }

    // The deletion order is checked while planning, so a dry run reports what an apply would refuse.
    const { order, heldByCycle } = deleteOrder([...agents.values()]);
    for (const t of targets) {
      if (t.agentId !== null && heldByCycle.has(t.agentId)) {
        t.purgeable = false;
        t.blockers = [...t.blockers, { kind: 'BASE_CYCLE', count: 1 }];
      }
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
    await recordEdgeRemovals(tx, { memoryIds: purgedMemoryIds }, input.actorUserId);
    // While the nodes are still there to name them: no foreign key removes a marker (#6483).
    await deleteEdgeSetMarksOfMemories(tx, purgedMemoryIds);
    await tx.urnAlias.deleteMany({
      where: { OR: [{ entityType: 'AGENT', entityId: { in: inSet } }, { entityType: 'MEMORY', entityId: { in: purgedMemoryIds } }] },
    });
    // Imports between the named Agents go first: each would go with its parent, and none then orders the deletes.
    await tx.agentImport.deleteMany({ where: { parentAgentId: { in: inSet }, importedAgentId: { in: inSet } } });
    const reclaimed = new Set<string>();
    for (const agent of order) {
      const memoryId = agent.system_memory_id;
      if (memoryId && memories.has(memoryId) && !reclaimed.has(memoryId)) {
        // A system memory has no user (only personal and private memories do), so no reclaimer is named.
        if (!await reclaimTombstonedMemory(tx, memoryId, [], pendingEdgeRepairs)) {
          throw new GraphQLError('A system memory could not be purged; nothing was removed.', { extensions: { code: 'AGENT_PURGE_REFUSED', refused: [] } });
        }
        reclaimed.add(memoryId);
      }
      const outcome = await deleteAgentTombstone(tx, agent.id);
      // The row is locked: one that is gone was removed under the lock by something this purge did not plan for.
      if (outcome === 'absent') throw changedWhilePlanning();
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
      cleared: t.clears,
    }));
    report.auditId = await writeAgentPurgeAudit(tx, { actorUserId: input.actorUserId, namedRefs: refs, removed });
    report.applied = true;
    return report;
  }, { timeout: PURGE_TX_TIMEOUT_MS, maxWait: 10_000 });
  await pendingEdgeRepairs.run(db);
  return purged;
}
