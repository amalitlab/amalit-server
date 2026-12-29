/**
 * #1880 (S4): the body of `core`'s rule `sessionCredentialReach` (`core/needs.ts`, "Who may read or write a memory"),
 * what a worker session's credential may reach (QMG A, Holger 2026-12-15): "everything the holder may reach in the
 * organization (or person) that owns the worker's App, plus public knowledge", and never more than the holder may
 * reach. It NARROWS: it never admits a memory the holder's own gates refuse; it only takes away.
 *
 * The App and the holder are read from the credential's own row, never from the request's App selection or a header
 * (#1880 S4 gate, condition 3).
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { AccessOperation } from '../../../core/needs.js';

type Db = Pick<PrismaClient, 'workerSessionCredential' | 'app' | 'memory' | 'worker'>;
/** What reading the credential's row and its App's owner needs (the App predicates ask only that). */
type OwnerDb = Pick<PrismaClient, 'workerSessionCredential' | 'app'>;

type CredentialOwner = {
  credential: { appId: string; holderUserId: string; workerId: string };
  app: { organizationId: string | null; ownerUserId: string | null; deletedAt?: Date | null };
};

/**
 * The credential's row and its App's owner, read on every call. Not memoized on the caller object: MCP keeps one auth
 * object per connection across requests, so a memo on it would keep a revoked credential's or a moved App's answer past
 * the request that read it (Bridget, blind delta N1 at be18ceee). (`core/lib/auth/memoryAccessMemo.ts` says the same of
 * the MCP access map, and so scopes its memo to one tool call with `AsyncLocalStorage`, never to the connection.) A list
 * asks the rule once for all its rows instead (`filterReadableMemoryRecords`).
 */
async function credentialOwner(db: OwnerDb, credentialId: string): Promise<CredentialOwner | null> {
  const credential = await db.workerSessionCredential.findUnique({
    where: { id: credentialId },
    select: { appId: true, holderUserId: true, workerId: true },
  });
  if (!credential) return null;
  const app = await db.app.findUnique({ where: { id: credential.appId }, select: { organizationId: true, ownerUserId: true, deletedAt: true } });
  return app ? { credential, app } : null;
}

/**
 * The memory ids of `memoryIds` a worker session's credential may reach for `operation`. A credential it cannot find, or
 * whose App is gone, reaches nothing. `delete` is judged as a write.
 */
export async function sessionCredentialAllows(
  db: Db,
  credentialId: string,
  memoryIds: readonly string[],
  operation: AccessOperation,
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(memoryIds)].filter(Boolean);
  if (ids.length === 0) return new Set();
  const owner = await credentialOwner(db, credentialId);
  if (!owner) return new Set();
  const { credential, app } = owner;
  const writes = operation === 'write' || operation === 'delete';
  const rows = await db.memory.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, class: true, userId: true, organizationId: true, ownerUserId: true, visibility: true },
  });

  // A write may not reach another worker's own working memory; it may still read it (the drafted rule, QMG A).
  let workerMemories = new Set<string>();
  let ownWorkingMemory: string | null = null;
  if (writes) {
    const workers = await db.worker.findMany({ where: { memoryId: { in: rows.map((r) => r.id) } }, select: { id: true, memoryId: true } });
    workerMemories = new Set(workers.map((w) => w.memoryId).filter((id): id is string => !!id));
    ownWorkingMemory = workers.find((w) => w.id === credential.workerId)?.memoryId ?? null;
  }

  const ofAppOwner = (row: { organizationId: string | null; ownerUserId: string | null }): boolean =>
    app.organizationId ? row.organizationId === app.organizationId : !!app.ownerUserId && row.ownerUserId === app.ownerUserId;

  const allowed = new Set<string>();
  for (const row of rows) {
    // The holder's own personal and private memories, also on the holder's own person App. `userId` names the owner of
    // every personal and private row (chk_personal_visibility_user; a free-standing private row has ownerUserId too).
    if ((row.class === 'personal' || row.class === 'private') && row.userId === credential.holderUserId) continue;
    if (ofAppOwner(row)) {
      if (writes && workerMemories.has(row.id) && row.id !== ownWorkingMemory) continue;
      allowed.add(row.id);
      continue;
    }
    // Public knowledge of any owner: read, list and record; never written or deleted.
    if (row.class === 'knowledge' && row.visibility === 'PUBLIC' && !writes) allowed.add(row.id);
  }
  return allowed;
}

/**
 * #1880 (S4): may a worker session's credential act in this App at all? Only in an App of the organization (or person)
 * that owns its own App: an App's participation surfaces (its nodes, its install memory, its served boot prompt, its
 * team work) read and write that App's memories, which are outside the reach of any other owner. Asked by
 * `isAppParticipant`, the one App-participation predicate, as impersonation bounds it to one organization.
 */
export async function sessionCredentialReachesApp(
  db: OwnerDb,
  credentialId: string,
  app: { organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  return (await sessionCredentialAppsReached(db, credentialId, [app])).length === 1;
}

/**
 * hadron-internal#202: {@link sessionCredentialAppsReached} as a `where` on `app`, for a list that counts and pages in the
 * database: the Apps of the owner of the credential's own App. `null` when the credential reaches no App.
 */
export async function sessionCredentialAppWhere(
  db: OwnerDb,
  credentialId: string,
): Promise<{ organizationId: string } | { organizationId: null; ownerUserId: string } | null> {
  const owner = await credentialOwner(db, credentialId);
  if (!owner) return null;
  if (owner.app.organizationId) return { organizationId: owner.app.organizationId };
  return owner.app.ownerUserId ? { organizationId: null, ownerUserId: owner.app.ownerUserId } : null;
}

/**
 * hadron-internal#213: the organization that owns a worker session credential's own App, the one organization whose scopes the
 * credential reads. `null` for a person-owned App (a person's App has no organization, whatever organizations its holder
 * belongs to) and for a credential or App that is gone.
 */
export async function sessionCredentialOrganizationId(db: OwnerDb, credentialId: string): Promise<string | null> {
  const owner = await credentialOwner(db, credentialId);
  // A soft-deleted App is gone (cor:dmo:050:12): its credential reads no organization's scopes.
  return owner && !owner.app.deletedAt ? owner.app.organizationId : null;
}

/**
 * hadron-internal#202: may a worker session's credential read this Agent? One of its own App's owner, or one installed in
 * a live App of that owner (an imported or granted Agent its App runs). A credential it cannot find reaches none.
 */
export async function sessionCredentialReachesAgent(
  db: OwnerDb & Pick<PrismaClient, 'appAgent'>,
  credentialId: string,
  agent: { id: string; organizationId: string | null; ownerUserId: string | null },
): Promise<boolean> {
  return (await sessionCredentialAgentsReached(db, credentialId, [agent])).length === 1;
}

/**
 * hadron-internal#203: {@link sessionCredentialReachesAgent} for many Agents, the credential's row read once and the
 * installs in one query: the Agents of `agents` it reaches, in their order. An install counts only in an App that is
 * neither deleted nor uninstalled.
 */
export async function sessionCredentialAgentsReached<A extends { id: string; organizationId: string | null; ownerUserId: string | null }>(
  db: OwnerDb & Pick<PrismaClient, 'appAgent'>,
  credentialId: string,
  agents: readonly A[],
): Promise<A[]> {
  if (agents.length === 0) return [];
  const where = await sessionCredentialAppWhere(db, credentialId);
  if (!where) return [];
  const owned = new Set((await sessionCredentialAppsReached(db, credentialId, agents)).map((agent) => agent.id));
  const rest = agents.filter((agent) => !owned.has(agent.id)).map((agent) => agent.id);
  const installed = rest.length === 0 ? new Set<string>() : new Set((await db.appAgent.findMany({
    where: { agentId: { in: rest }, app: { ...where, deletedAt: null, uninstalledAt: null } },
    select: { agentId: true },
  })).map((row) => row.agentId));
  return agents.filter((agent) => owned.has(agent.id) || installed.has(agent.id));
}

/**
 * hadron-internal#203: {@link sessionCredentialAgentsReached} as a `where` on `agent`, for a list that counts and pages in
 * the database: the Agents of the owner of the credential's own App, and those installed in a live App of that owner.
 * `null` when the credential reaches no Agent.
 */
export async function sessionCredentialAgentWhere(db: OwnerDb, credentialId: string): Promise<Prisma.AgentWhereInput | null> {
  const where = await sessionCredentialAppWhere(db, credentialId);
  return where ? agentsOfAppOwnerWhere(where) : null;
}

/** The owner of a worker session credential's own App, as {@link sessionCredentialAppWhere} answers it. */
export type CredentialAppOwnerWhere = NonNullable<Awaited<ReturnType<typeof sessionCredentialAppWhere>>>;

/**
 * hadron-internal#207: {@link sessionCredentialAgentWhere} for an owner already read: the Agents of that owner, and those
 * installed in a live App of it.
 */
export function agentsOfAppOwnerWhere(where: CredentialAppOwnerWhere): Prisma.AgentWhereInput {
  return { OR: [where, { appAgents: { some: { app: { ...where, deletedAt: null, uninstalledAt: null } } } }] };
}

/** #7970: {@link sessionCredentialReachesApp} for many Apps, the credential's row read once: the Apps of `apps` it reaches. */
export async function sessionCredentialAppsReached<A extends { organizationId: string | null; ownerUserId: string | null }>(
  db: OwnerDb,
  credentialId: string,
  apps: readonly A[],
): Promise<A[]> {
  const owner = await credentialOwner(db, credentialId);
  if (!owner) return [];
  return apps.filter((app) => (owner.app.organizationId
    ? app.organizationId === owner.app.organizationId
    : !!owner.app.ownerUserId && app.organizationId === null && app.ownerUserId === owner.app.ownerUserId));
}
