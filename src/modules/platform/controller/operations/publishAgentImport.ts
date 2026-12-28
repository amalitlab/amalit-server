/**
 * Publish a dependency edge from a parent Agent to an imported Agent.
 * Per spec 008-agent-installation FR-005 + research.md §R-8 (sparse-int
 * positions) + §R-2 (AgentOrgGrant as the universal Builder grant).
 *
 * Validation:
 *   1. Self-import is rejected (`parentAgentId !== importedAgentId`).
 *   2. v1 enforces 1-level imports (hrn:node:hadronmemory.com:specs:cor:dmo:050:06), in BOTH orders of
 *      publication (#6171): `importedAgentId` must not already import, and `parentAgentId` must not already be
 *      imported. Competing publications serialize on both Agents first (`lockAgentImportGraph`), so the two
 *      checks read what the other committed. A graph written before #6171 is not repaired; every new edge
 *      that would deepen it is refused.
 *   3. The parent Agent's org needs an active `AgentOrgGrant(parentAgent.organization_id, importedAgentId)`, the
 *      licence to bundle the dep. #6970 (hrn:node:hadronmemory.com:specs:cor:dmo:050:07): judged with
 *      `classifyOrgAgentLicense`, as clone does. An own-org Agent with no grant row has its grant provisioned here, in
 *      the publish transaction, after the depth checks; the licence is judged again after that write, so a refused
 *      publish (a later refusal, or a row that is not active once written) rolls the grant back with it. Every other
 *      answer throws `MissingGrantError`; an inactive grant (revoked, expired, never activated) is never reactivated.
 *   4. Position uniqueness within `(parent_agent_id, position)` is enforced
 *      by the @@unique constraint at the DB layer; collisions surface as
 *      `PositionConflictError`.
 *   5. #9156 (cor:dmo:050:06): publishing an import that already exists, after every check above, answers the existing
 *      one unchanged when `position` and `required` are the same, and is refused when either differs. Nothing is written.
 */

import type { PrismaClient, Prisma } from '../../../../generated/prisma/index.js';
import { withAuthorizedTx } from '../../../auth/api/graphql/schema/authorizedTx.js';
import { type Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireAgentDefinitionAccess } from '../../lib/auth/agentDefinitionAccess.js';
import { liveAppsWhereInstalled } from '../../lib/grants/agentInstallDeparture.js';
import { collectInstallGrantReport, writeInstallGrantRequests } from '../../lib/grants/installRequests.js';
import { resolveAppInstallation } from '../../lib/appInstallations.js';
import { reconcileInstallWorkers } from '../../lib/installWorkers.js';
import { classifyOrgAgentLicense, type OrgAgentLicense } from '../../lib/auth/orgAgentInstallLicense.js';
import { ensureAgentOrgGrant } from './ensureAgentOrgGrant.js';

export class SelfImportError extends Error {
  constructor() {
    super('An Agent cannot import itself.');
    this.name = 'SelfImportError';
  }
}

/**
 * #7667 (cor:api:260:01): a parent Agent with no Organization cannot import. `AgentImport` and `AgentOrgGrant` model an
 * organization-to-organization licence, which a user-owned parent has no side of (built as, not ruled: cor:dmo:050:06).
 * A typed refusal, so a client sees a code it can act on instead of `INTERNAL_SERVER_ERROR`. Its code is its `name`.
 */
export class AgentImportUserParentUnsupportedError extends Error {
  constructor() {
    super('A user-owned Agent cannot import other Agents: imports are defined only for an organization-owned parent.');
    this.name = 'AGENT_IMPORT_USER_PARENT_UNSUPPORTED';
  }
}

export class MultiLevelImportError extends Error {
  /**
   * `imports` (the original case): the Agent to be imported already imports others. `imported` (#6171): the parent is
   * already imported by another Agent. One class and one GraphQL code for both; the message says which is true.
   */
  constructor(agentId: string, reason: 'imports' | 'imported' = 'imports') {
    super(
      reason === 'imported'
        ? `Agent ${agentId} is already imported by another Agent. v1 supports 1-level imports only.`
        : `Agent ${agentId} already imports other Agents. v1 supports 1-level imports only.`,
    );
    this.name = 'MultiLevelImportError';
  }
}

/**
 * #6171: the advisory-lock domain of the import graph, one key per Agent:
 * `pg_advisory_xact_lock(hashtext(AGENT_IMPORT_GRAPH_LOCK_DOMAIN), hashtext(agentId))`. Exported so a test standing in
 * for a competing publication on its own connection takes exactly this key.
 */
export const AGENT_IMPORT_GRAPH_LOCK_DOMAIN = 'agent-import-graph';

/**
 * #6171 (hrn:node:hadronmemory.com:specs:cor:dmo:050:06): serialize import publications that share an Agent, before
 * either depth check reads the graph. Both Agents' keys are taken EXCLUSIVELY, in one global order (sorted ids), so two
 * publications never wait on each other in a cycle. Two publications that could together build a two-level path
 * (A→B and B→C) always share the middle Agent, so one waits until the other commits or rolls back, then re-reads.
 *
 * A dedicated advisory domain, not the Agents' authority anchors: an exclusive authority anchor would also block every
 * grant writer of those Agents, and upgrading the anchors' shared row locks in place could deadlock two publications.
 * It is taken in `withAuthorizedTx`'s `afterAnchors` hook: after the shared authority anchors, before any row lock,
 * and only `publishAgentImport` and `cloneAgent` take this domain, each only there and in sorted-id order, so it adds no lock-order cycle. Read Committed: each check after the wait is a
 * fresh statement and sees what the winner committed.
 */
export async function lockAgentImportGraph(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, agentIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(agentIds)].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${AGENT_IMPORT_GRAPH_LOCK_DOMAIN}), hashtext(${id}))`;
  }
}

/**
 * The refusal of an import the parent's org is not licensed to bundle. One class and one GraphQL code
 * (`MissingGrantError`, which the portal's bundle action shows the server's text for) for every licence answer; the text
 * says what is true, and advises subscribing only where a subscription can be made (#6970): another organization's
 * PUBLIC Agent with no grant row (`SUBSCRIBABLE`). An inactive grant of either kind is never reactivated by
 * subscribing, an organization cannot subscribe to its own Agent, and a non-PUBLIC foreign Agent cannot be subscribed.
 */
export class MissingGrantError extends Error {
  /** `license` is required, and judged by an exhaustive switch: a new `OrgAgentLicense` variant fails tsc here (#7464). */
  constructor(orgId: string, agentId: string, license: OrgAgentLicense) {
    const base = `You don't have an active license to bundle Agent ${agentId} from Org ${orgId}.`;
    super(missingGrantText(base, license));
    this.name = 'MissingGrantError';
  }
}

function missingGrantText(base: string, license: OrgAgentLicense): string {
  switch (license) {
    case 'SUBSCRIBABLE':
      return `${base} Subscribe to it first.`;
    case 'SAME_ORG_INACTIVE':
    case 'FOREIGN_INACTIVE':
      return `${base} The organization's grant to it is inactive and is not reactivated.`;
    // No advice is true for these: the Agent is not to be subscribed to, is gone, or the publish was not refused for a licence.
    case 'CONCEALED':
    case 'GONE':
    case 'LICENSED':
    case 'SAME_ORG_PROVISIONABLE':
      return base;
    default:
      license satisfies never; // a new variant fails tsc here; at run time the refusal stays a MissingGrantError
      return base;
  }
}

export class PositionConflictError extends Error {
  constructor(parentAgentId: string, position: number) {
    super(
      `Position ${position} is already used under parent Agent ${parentAgentId}. Pick a different position.`,
    );
    this.name = 'PositionConflictError';
  }
}

/** #9156: the import exists with another `position` or `required`. Publishing creates an import; it changes none. */
export class AgentImportAlreadyExistsError extends Error {
  constructor(parentAgentId: string, importedAgentId: string, position: number, required: boolean) {
    super(
      `Agent ${parentAgentId} already imports Agent ${importedAgentId} at position ${position}, required ${required}. ` +
        `An import cannot be changed by publishing it again.`,
    );
    this.name = 'AGENT_IMPORT_ALREADY_EXISTS';
  }
}

interface PublishAgentImportInput {
  parentAgentId: string;
  importedAgentId: string;
  position: number;
  required?: boolean;
  actorId?: string | null;
}

/** Publish under both Agents’ liveness fences; recheck caller authority when invoked by the API (cor:dmo:050:06). */
export async function publishAgentImport(
  db: PrismaClient,
  input: PublishAgentImportInput,
  ctx?: Context,
) {
  const { parentAgentId, importedAgentId, position, required = true, actorId = null } = input;

  // 1. Self-import.
  if (parentAgentId === importedAgentId) {
    throw new SelfImportError();
  }

  const parentBefore = await db.agent.findUniqueOrThrow({ where: { id: parentAgentId } });
  return withAuthorizedTx(ctx ?? { workerCredential: null, db, roles: [] }, [
    { kind: 'agent', id: parentAgentId },
    { kind: 'agent', id: importedAgentId },
    ...(parentBefore.organizationId ? [{ kind: 'org' as const, id: parentBefore.organizationId }] : []),
    ...(parentBefore.ownerUserId ? [{ kind: 'user' as const, id: parentBefore.ownerUserId }] : []),
  ], async txCtx => {
    const parent = await txCtx.db.agent.findUniqueOrThrow({ where: { id: parentAgentId } });
    if (parent.organizationId !== parentBefore.organizationId || parent.ownerUserId !== parentBefore.ownerUserId) {
      throw new Error('Agent ownership changed; retry the import');
    }
    // #6902 (QPF A): the definition gate, as the resolver's; the platform role alone does not publish an import.
    if (ctx) await requireAgentDefinitionAccess(txCtx, parent);
  }, async (tx, txCtx) => {
    // 2. 1-level enforcement (cor:dmo:050:06), both orders (#6171), read after the graph lock (afterAnchors below).
    //    The imported Agent must not itself be a parent...
    const importedAsParent = await tx.agentImport.findFirst({
      where: { parentAgentId: importedAgentId },
      select: { parentAgentId: true },
    });
    if (importedAsParent) {
      throw new MultiLevelImportError(importedAgentId);
    }
    //    ...and the parent must not itself be imported (A→B, then B→C).
    const parentAsImported = await tx.agentImport.findFirst({
      where: { importedAgentId: parentAgentId },
      select: { parentAgentId: true },
    });
    if (parentAsImported) {
      throw new MultiLevelImportError(parentAgentId, 'imported');
    }

    // 3. Builder grant: the parent Agent's owning org must have an active
    //    AgentOrgGrant for the imported Agent (#6970: provisioned here for its own Agent).
    const parentAgent = await tx.agent.findUniqueOrThrow({
      where: { id: parentAgentId },
      select: { organizationId: true },
    });
    // AgentOrgGrant/AgentImport model an org-to-org licensing relationship —
    // not yet defined for a user-owned parent Agent.
    if (!parentAgent.organizationId) {
      throw new AgentImportUserParentUnsupportedError();
    }
    const license = await classifyOrgAgentLicense(tx, parentAgent.organizationId, importedAgentId);
    if (license === 'SAME_ORG_PROVISIONABLE') {
      await ensureAgentOrgGrant(tx, parentAgent.organizationId, importedAgentId, { createdBy: actorId });
    } else if (license !== 'LICENSED') {
      throw new MissingGrantError(parentAgent.organizationId, importedAgentId, license);
    }
    // Judged again after the write, as clone does: the insert leaves an existing row as it is, so a row another writer
    // stored in between (or a revoke that landed) is seen here, and the refusal rolls back this transaction's grant.
    const after = await classifyOrgAgentLicense(tx, parentAgent.organizationId, importedAgentId);
    if (after !== 'LICENSED') {
      throw new MissingGrantError(parentAgent.organizationId, importedAgentId, after);
    }

    // 4. #9156: an existing edge. Read, not inferred from a P2002 (a call can break both unique rules at once), and
    //    under the graph lock, so a competing identical publish has committed or rolled back before this statement.
    const existing = await tx.agentImport.findUnique({
      where: { parentAgentId_importedAgentId: { parentAgentId, importedAgentId } },
    });
    if (existing) {
      if (existing.position === position && existing.required === required) return existing;
      throw new AgentImportAlreadyExistsError(parentAgentId, importedAgentId, existing.position, existing.required);
    }

    // 5. INSERT — the @@unique([parent_agent_id, position]) constraint catches
    //    collisions; surface those as PositionConflictError.
    // #4175: the Apps where the parent is installed gain a derived install of the imported agent. Judge which are NEW before the write.
    const parentApps = (await liveAppsWhereInstalled(tx, parentAgentId)).sort();
    const newlyDerivedIn: string[] = [];
    for (const appId of parentApps) if (!(await resolveAppInstallation(tx as never, appId, importedAgentId))) newlyDerivedIn.push(appId);
    try {
      const created = await tx.agentImport.create({
        data: {
          parentAgentId,
          importedAgentId,
          position,
          required,
          agentOrgGrantOrgId: parentAgent.organizationId,
          agentOrgGrantAgentId: importedAgentId,
          createdBy: actorId,
        },
      });
      // #8878 (#6382 W5) and #8920 E003 P2 (plan 4.2): in each App where the parent is installed, the imported agent is installed by
      // derivation now, so it has a Worker: its Workers record the importer (unless a row install witnesses them), a strand an earlier
      // import removal left is cleared, and an App with none gets the nameless PLATFORM one. Before the grant rows.
      for (const appId of parentApps) {
        await reconcileInstallWorkers(tx, { appId, agentId: importedAgentId, byUserId: actorId ?? null, make: true, onNoWitness: 'strand' });
      }
      // #4175 (cor:acl:140:01): each App that now installs the imported agent by derivation gets its grant requests as pending grants.
      // AgentImport! carries no report: a stated limit of #4175, follow-up #5525.
      for (const appId of newlyDerivedIn) {
        const report = await writeInstallGrantRequests(tx, { appId, agentIds: [importedAgentId], triggeredByUserId: actorId ?? null });
        await collectInstallGrantReport(txCtx, report);
      }
      return created;
    } catch (e: unknown) {
      if (
        typeof e === 'object' &&
        e !== null &&
        (e as Prisma.PrismaClientKnownRequestError).code === 'P2002'
      ) {
        // Unique violation. Determine whether it was the position constraint
        // or the PK by inspecting the meta target (Prisma surfaces field names).
        const target = ((e as Prisma.PrismaClientKnownRequestError).meta as
          | { target?: string[] }
          | undefined)?.target;
        if (target?.includes('position')) {
          throw new PositionConflictError(parentAgentId, position);
        }
      }
      throw e;
    }
  }, {
    // #6171: serialize on both Agents before any row lock and before the depth checks read the graph.
    afterAnchors: (tx) => lockAgentImportGraph(tx, [parentAgentId, importedAgentId]),
  });
}
