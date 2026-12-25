/**
 * #5839 — `purgeDeletedAgents`: a platform admin permanently removes named soft-deleted Agents, with their own
 * soft-deleted system memories and the URN aliases that point at either, so the URN can be taken again
 * (hrn:node:hadronmemory.com:specs:cor:dmo:010:04, "Purging a deleted Agent", Decided on QBK = A).
 *
 * Pins, one per acceptance line of the issue: the non-admin refusal before any lookup, the dry run, the apply (and the
 * slug free again for a create and a rename), the live and pair refusals, one pin per blocking kind (each refused
 * whole, nothing deleted, kind and count only), the alias pins, the hard-delete trace of ruling 0063, and the audit
 * row in the delete's own transaction.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { deleteAgentTombstone } from '../../../lib/agentTombstone.js';
import { buildSchema } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

// A seam on the audit write, so one pin can make it fail and prove the deletes roll back with it.
const seam = vi.hoisted(() => ({ failAudit: false }));
vi.mock('../../../lib/agentPurge/audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/agentPurge/audit.js')>();
  return {
    ...actual,
    writeAgentPurgeAudit: vi.fn(async (...args: Parameters<typeof actual.writeAgentPurgeAudit>) => {
      if (seam.failAudit) throw new Error('audit write failed (test seam)');
      return actual.writeAgentPurgeAudit(...args);
    }),
  };
});

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;

type Tomb = { id: string; urn: string; slug: string; systemMemoryId: string; systemMemoryUrn: string };
type Count = { kind: string; count: number };

let org: { id: string; urn: string };
let orgAdmin: Context;
let platformAdmin: Context;
let platformAdminId: string;
let appId: string;

const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: any) => e);
const purge = (refs: string[], apply?: boolean, ctx: Context = platformAdmin) =>
  M.purgeDeletedAgents({}, { input: { refs, ...(apply === undefined ? {} : { apply }) } }, ctx);
const kinds = (counts: Count[]) => Object.fromEntries(counts.map((c) => [c.kind, c.count]));

const snapshot = async () => ({
  agents: await db.agent.findMany({ orderBy: { id: 'asc' }, select: { id: true, deletedAt: true } }),
  memories: await db.memory.findMany({ orderBy: { id: 'asc' }, select: { id: true, deletedAt: true } }),
  aliases: await db.urnAlias.findMany({ orderBy: { id: 'asc' }, select: { id: true } }),
  nodes: await db.node.count(),
  audits: await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*)::bigint AS n FROM agent_purge_audits`,
});

let n = 0;
async function tombstone(name = `Doomed ${++n}`): Promise<Tomb> {
  const agent = await M.createAgent({}, { name, orgRef: org.urn }, orgAdmin);
  const row = await db.agent.findUniqueOrThrow({ where: { id: agent.id } });
  const mem = await db.memory.findUniqueOrThrow({ where: { id: row.systemMemoryId! } });
  await M.deleteAgent({}, { ref: agent.id }, orgAdmin);
  return { id: row.id, urn: row.urn, slug: row.urn.slice(org.urn.length + 1), systemMemoryId: mem.id, systemMemoryUrn: mem.urn };
}

/** A child may extend only a live base (a trigger refuses a retired one): revive the base for the write, then retire it again. */
async function extendWhileLive(childId: string, baseId: string) {
  const { deletedAt } = await db.agent.findUniqueOrThrow({ where: { id: baseId } });
  await db.agent.update({ where: { id: baseId }, data: { deletedAt: null } });
  await db.agent.update({ where: { id: childId }, data: { extendsAgentId: baseId } });
  await db.agent.update({ where: { id: baseId }, data: { deletedAt } });
}

/** The refused entry of an apply refusal, by the ref the caller named. */
function refusedEntry(err: any, ref: string): { ref: string; blockers: Count[] } {
  expect(err?.extensions?.code).toBe('AGENT_PURGE_REFUSED');
  const entry = (err.extensions.refused as Array<{ ref: string; blockers: Count[] }>).find((r) => r.ref === ref);
  expect(entry).toBeDefined();
  return entry!;
}

beforeEach(async () => {
  seam.failAudit = false;
  await cleanDb(db);
  const s = generateId().slice(-6).toLowerCase();
  org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `purge5839-${s}.example` }, select: { id: true, urn: true } });
  const owner = await db.user.create({ data: { id: generateId(), name: 'owner', handle: `own-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  orgAdmin = { db, userId: owner.id, roles: ['READER'], organizationId: org.id } as unknown as Context;
  const admin = await db.user.create({ data: { id: generateId(), name: 'pa', handle: `pa-${s}`, roles: ['ADMIN'] } });
  platformAdminId = admin.id;
  platformAdmin = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } })).id;
});

describe('#5839 who may purge', () => {
  it('a non-admin is refused before any lookup: the same answer for a tombstone, a missing id and junk', async () => {
    const t = await tombstone();
    const before = await snapshot();
    const answers = await Promise.all([
      refusal(purge([t.id], true, orgAdmin)),
      refusal(purge([t.urn], false, orgAdmin)),
      refusal(purge([generateId()], true, orgAdmin)),
      refusal(purge(['not a ref at all'], true, orgAdmin)),
      refusal(purge([t.id], true, { db, userId: platformAdminId, roles: [] } as unknown as Context)), // an impersonated session carries no roles
      // and one marked as impersonated is refused even if it carried them
      refusal(purge([t.id], true, { db, userId: platformAdminId, roles: ['ADMIN'], impersonation: { orgId: org.id } } as unknown as Context)),
      // and an admin role with no person behind it (the audit row names one)
      refusal(purge([t.id], true, { db, roles: ['ADMIN'] } as unknown as Context)),
    ]);
    for (const err of answers) {
      expect(err?.extensions?.code).toBe('FORBIDDEN');
      expect(err.message).toBe(answers[0].message);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe('#5839 dry run and apply', () => {
  it('a dry run is the default: it deletes nothing and lists what an apply would delete', async () => {
    const t = await tombstone();
    const before = await snapshot();
    const report = await purge([t.urn]);
    expect(report.applied).toBe(false);
    expect(report.auditId).toBeNull();
    expect(report.targets).toHaveLength(1);
    const [entry] = report.targets;
    expect(entry).toMatchObject({ ref: t.urn, agentId: t.id, agentUrn: t.urn, systemMemoryId: t.systemMemoryId, systemMemoryUrn: t.systemMemoryUrn, purgeable: true, blockers: [] });
    expect(kinds(entry.removes)).toMatchObject({ AGENT: 1, SYSTEM_MEMORY: 1 });
    expect(report.leftInPlace.length).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(before);
  });

  // hadron-internal#32 (cor:acl:120:01): a platform admin's read of a system memory follows the record gate, so the admin
  // does not read the memory of a soft-deleted Agent; the purge is a write, and it still removes that memory.
  it('the purging platform admin does not read the tombstone\'s system memory, and the apply still removes it', async () => {
    const t = await tombstone();
    expect(await (resolvers.Query as any).memory({}, { ref: `hrn:mem:${t.systemMemoryUrn}` }, platformAdmin)).toBeNull();
    const report = await purge([t.urn], true);
    expect(report.applied).toBe(true);
    expect(await db.memory.findUnique({ where: { id: t.systemMemoryId } })).toBeNull();
    expect(await db.agent.findUnique({ where: { id: t.id } })).toBeNull();
  });

  it('an apply removes the Agent and its system memory; the slug is free again for a create and for a rename', async () => {
    const t = await tombstone();
    const u = await tombstone();
    const report = await purge([t.id, u.urn], true);
    expect(report.applied).toBe(true);
    expect(report.auditId).toEqual(expect.any(String));
    for (const x of [t, u]) {
      expect(await db.agent.count({ where: { id: x.id } })).toBe(0);
      expect(await db.memory.count({ where: { id: x.systemMemoryId } })).toBe(0);
    }
    // create with the supplied slug, and rename a live Agent onto the other one (#5427 refused it while the tombstone held it)
    const created = await M.createAgent({}, { name: 'Again', slug: t.slug, orgRef: org.urn }, orgAdmin);
    expect(created.urn).toBe(t.urn);
    const keeper = await M.createAgent({}, { name: 'Keeper', orgRef: org.urn }, orgAdmin);
    const renamed = await M.updateAgent({}, { ref: keeper.id, urn: u.slug }, orgAdmin);
    expect(renamed.urn).toBe(u.urn);
  });

  it('the audit row names who, what was named and what was deleted', async () => {
    const t = await tombstone();
    const report = await purge([t.urn], true);
    const [audit] = await db.$queryRaw<Array<{ id: string; actor_user_id: string; named_refs: unknown; removed: any }>>`
      SELECT id, actor_user_id, named_refs, removed FROM agent_purge_audits`;
    expect(audit).toMatchObject({ id: report.auditId, actor_user_id: platformAdminId, named_refs: [t.urn] });
    expect(audit.removed[0]).toMatchObject({ agentId: t.id, agentUrn: t.urn, systemMemoryId: t.systemMemoryId, systemMemoryUrn: t.systemMemoryUrn });
  });

  it('the audit row is append-only', async () => {
    const t = await tombstone();
    await purge([t.urn], true);
    await expect(db.$executeRaw`UPDATE agent_purge_audits SET actor_user_id = 'x'`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM agent_purge_audits`).rejects.toThrow(/append-only/);
  });

  it('the audit row is written in the same transaction as the deletes: a failed audit write deletes nothing', async () => {
    const t = await tombstone();
    const before = await snapshot();
    seam.failAudit = true;
    expect(await refusal(purge([t.urn], true))).not.toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  it('a missing target (admin) is refused, and the whole apply with it: the other named target is untouched', async () => {
    const t = await tombstone();
    const missing = `${org.urn}:never-was`;
    const dry = await purge([t.urn, missing]);
    expect(dry.targets.find((x: any) => x.ref === missing)).toMatchObject({ agentId: null, purgeable: false, blockers: [{ kind: 'NOT_FOUND', count: 1 }] });
    const before = await snapshot();
    const err = await refusal(purge([t.urn, missing], true));
    expect(refusedEntry(err, missing).blockers).toEqual([{ kind: 'NOT_FOUND', count: 1 }]);
    expect(await snapshot()).toEqual(before);
  });
});

describe('#5839 live targets and the pair rule', () => {
  it('a live Agent is refused; nothing is deleted', async () => {
    const live = await M.createAgent({}, { name: 'Live One', orgRef: org.urn }, orgAdmin);
    const before = await snapshot();
    const err = await refusal(purge([live.id], true));
    expect(kinds(refusedEntry(err, live.id).blockers)).toMatchObject({ LIVE_AGENT: 1 });
    expect(await snapshot()).toEqual(before);
  });

  it('a soft-deleted Agent whose system memory is live is refused', async () => {
    const t = await tombstone();
    await db.memory.update({ where: { id: t.systemMemoryId }, data: { deletedAt: null } });
    const before = await snapshot();
    expect(kinds(refusedEntry(await refusal(purge([t.id], true)), t.id).blockers)).toMatchObject({ LIVE_SYSTEM_MEMORY: 1 });
    expect(await snapshot()).toEqual(before);
  });

  it('and the reverse: a live Agent whose system memory is soft-deleted is refused', async () => {
    const t = await tombstone();
    await db.agent.update({ where: { id: t.id }, data: { deletedAt: null } });
    const before = await snapshot();
    expect(kinds(refusedEntry(await refusal(purge([t.id], true)), t.id).blockers)).toMatchObject({ LIVE_AGENT: 1 });
    expect(await snapshot()).toEqual(before);
  });
});

/**
 * One pin per blocking kind. Each `arrange` writes the referencing row and returns its id (or a name it carries), which
 * the refusal must never contain: an admin learns the kind and the count, never the referencing row.
 */
const BLOCKERS: Array<{ kind: string; arrange: (t: Tomb) => Promise<string> }> = [
  { kind: 'BASE_OF_AGENT', arrange: async (t) => {
    const child = await M.createAgent({}, { name: 'Child Live', orgRef: org.urn }, orgAdmin);
    await extendWhileLive(child.id, t.id);
    return child.id;
  } },
  { kind: 'BASE_OF_AGENT', arrange: async (t) => { // a SOFT-DELETED child not named in the list blocks too (Restrict)
    const child = await M.createAgent({}, { name: 'Child Gone', orgRef: org.urn }, orgAdmin);
    await extendWhileLive(child.id, t.id);
    await db.agent.update({ where: { id: child.id }, data: { deletedAt: new Date() } });
    return child.id;
  } },
  { kind: 'AGENT_IMPORT', arrange: async (t) => {
    const parent = await M.createAgent({}, { name: 'Importer', orgRef: org.urn }, orgAdmin);
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: t.id, revokedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: parent.id, importedAgentId: t.id, position: 0, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: t.id } });
    return parent.id;
  } },
  { kind: 'WORKER', arrange: async (t) => {
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: t.id, name: 'Wanda', slug: 'wanda' } });
    return w.id;
  } },
  { kind: 'APP_INSTALL', arrange: async (t) => {
    await db.appAgent.create({ data: { appId, agentId: t.id } });
    return appId;
  } },
  { kind: 'AGENT_ORG_GRANT', arrange: async (t) => {
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: t.id } });
    return org.id;
  } },
  { kind: 'INSTALL_MEMORY', arrange: async (t) => { // soft-deleted, and still blocks (createAgent's reclaim refusal)
    const m = await db.memory.create({ data: { id: generateId(), organizationId: org.id, appId, urn: `${org.urn}:app-install-${t.slug}`, name: 'install', class: 'system', isInstallMemory: true, installOfAgentId: t.id, deletedAt: new Date() } });
    return m.id;
  } },
  { kind: 'AGENT_MEMORY', arrange: async (t) => {
    const u = await db.user.create({ data: { id: generateId(), name: 'p', handle: `p-${generateId().slice(-6).toLowerCase()}` } });
    const m = await db.memory.create({ data: { id: generateId(), organizationId: org.id, appId, userId: u.id, urn: `${org.urn}:personal-${t.slug}`, name: 'personal', class: 'personal', userMemoryOfAgentId: t.id } });
    return m.id;
  } },
  { kind: 'AGENT_MEMORY', arrange: async (t) => { // #6449 security P2-1: SOFT-DELETED and App-scoped still blocks (chk_memory_personal_agent_id forbids clearing its Agent)
    const u = await db.user.create({ data: { id: generateId(), name: 'p', handle: `p-${generateId().slice(-6).toLowerCase()}` } });
    const m = await db.memory.create({ data: { id: generateId(), organizationId: org.id, appId, userId: u.id, urn: `${org.urn}:private-${t.slug}`, name: 'private', class: 'private', userMemoryOfAgentId: t.id, deletedAt: new Date() } });
    return m.id;
  } },
  { kind: 'OPEN_SESSION', arrange: async (t) => {
    const s = await db.session.create({ data: { id: generateId(), appId, agentId: t.id } });
    return s.id;
  } },
  { kind: 'APP_RUN', arrange: async (t) => { // any run, whatever its status: run history is kept
    const r = await db.appRun.create({ data: { id: generateId(), organizationId: org.id, appId, agentId: t.id, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', status: 'COMPLETED' } });
    return r.id;
  } },
  { kind: 'AGENT_SCHEDULE', arrange: async (t) => {
    const s = await db.agentSchedule.create({ data: { id: generateId(), organizationId: org.id, appId, agentId: t.id, name: 'nightly-secret-name', cron: '0 0 * * *', entryNodeUrn: 'hrn:node:example.com:synthetic:entry' } });
    return s.name;
  } },
  { kind: 'AGENT_WEBHOOK', arrange: async (t) => {
    const w = await db.agentWebhook.create({ data: { id: generateId(), organizationId: org.id, appId, agentId: t.id, name: 'hook-secret-name', secret: 's', entryNodeUrn: 'hrn:node:example.com:synthetic:entry' } });
    return w.name;
  } },
  { kind: 'MEMORY_SUBSCRIPTION', arrange: async (t) => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'sub', urn: `sub-${generateId().slice(-6).toLowerCase()}.example` } });
    await db.memorySubscription.create({ data: { memoryId: t.systemMemoryId, organizationId: other.id } });
    return other.id;
  } },
  { kind: 'APP_MEMORY_LINK', arrange: async (t) => {
    await db.appMemoryLink.create({ data: { appId, memoryId: t.systemMemoryId, attachedBy: platformAdminId } });
    return appId;
  } },
  { kind: 'MEMORY_SHARE', arrange: async (t) => {
    const u = await db.user.create({ data: { id: generateId(), name: 'g', handle: `g-${generateId().slice(-6).toLowerCase()}` } });
    await db.memoryShare.create({ data: { memoryId: t.systemMemoryId, granteeId: u.id, grantorId: platformAdminId, role: 'reader' } });
    return u.id;
  } },
  { kind: 'SCOPE_MEMORY', arrange: async (t) => {
    const scope = await db.scope.create({ data: { name: 'foreign-scope-name', organizationId: org.id } });
    await db.scopeMemory.create({ data: { scopeId: scope.id, memoryId: t.systemMemoryId, position: 0 } });
    return scope.id;
  } },
  { kind: 'AGENT_MEMORY_ITEM', arrange: async (t) => { // another Agent lists the system memory among its memories
    const other = await M.createAgent({}, { name: 'Reader Agent', orgRef: org.urn }, orgAdmin);
    await db.agentMemoryItem.create({ data: { agentId: other.id, memoryId: t.systemMemoryId } });
    return other.id;
  } },
  { kind: 'MEMORY_OPEN_SESSION', arrange: async (t) => {
    const s = await db.session.create({ data: { id: generateId(), appId, memoryId: t.systemMemoryId } });
    return s.id;
  } },
  { kind: 'SHARED_SYSTEM_MEMORY', arrange: async (t) => { // another Agent row names the same system memory (no foreign key)
    const other = await M.createAgent({}, { name: 'Same Memory', orgRef: org.urn }, orgAdmin);
    await db.agent.update({ where: { id: other.id }, data: { systemMemoryId: t.systemMemoryId } });
    return other.id;
  } },
  { kind: 'MEMORY_WORKER', arrange: async (t) => { // another Agent's Worker whose memory is the system memory (SetNull)
    const other = await M.createAgent({}, { name: 'Worker Agent', orgRef: org.urn }, orgAdmin);
    const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: other.id, memoryId: t.systemMemoryId, name: 'Mona', slug: 'mona' } });
    return w.id;
  } },
  { kind: 'NOT_OWN_SYSTEM_MEMORY', arrange: async (t) => { // an App's install memory is never part of a purge
    await db.memory.update({ where: { id: t.systemMemoryId }, data: { appId, isInstallMemory: true } });
    return appId;
  } },
  { kind: 'QUESTION', arrange: async (t) => { // refused THROUGH core's beforeMemoryRemoved ask (platform's question rule)
    const q = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'questions:secret:loc', name: 'q', role: 'question' } });
    return q.loc;
  } },
];

describe('#5839 one pin per blocking kind: refused whole, nothing deleted, kind and count only', () => {
  it.each(BLOCKERS.map((b, i) => [`${b.kind} #${i}`, b] as const))('%s', async (_label, b) => {
    const t = await tombstone();
    const marker = await b.arrange(t);
    const dry = await purge([t.urn]);
    expect(dry.targets[0].purgeable).toBe(false);
    expect(kinds(dry.targets[0].blockers)).toMatchObject({ [b.kind]: expect.any(Number) });
    const before = await snapshot();
    const err = await refusal(purge([t.urn], true));
    const entry = refusedEntry(err, t.urn);
    const blocker = entry.blockers.find((x) => x.kind === b.kind)!;
    expect(blocker.count).toBeGreaterThanOrEqual(1);
    expect(Object.keys(blocker).sort()).toEqual(['count', 'kind']);
    expect(JSON.stringify({ message: err.message, extensions: err.extensions })).not.toContain(marker);
    expect(await snapshot()).toEqual(before);
  });

  it('a soft-deleted base child NAMED in the same list is purged with its base', async () => {
    const base = await tombstone('Base Gone');
    const child = await tombstone('Child Gone Too');
    await db.agent.update({ where: { id: child.id }, data: { deletedAt: null } });
    await extendWhileLive(child.id, base.id);
    await db.agent.update({ where: { id: child.id }, data: { deletedAt: new Date() } });
    const report = await purge([base.urn, child.urn], true);
    expect(report.applied).toBe(true);
    expect(await db.agent.count({ where: { id: { in: [base.id, child.id] } } })).toBe(0);
  });

  it('removed with it: revoked org grants, ended sessions keep their rows with the Agent cleared', async () => {
    const t = await tombstone();
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: t.id, revokedAt: new Date() } });
    const ended = await db.session.create({ data: { id: generateId(), appId, agentId: t.id, endedAt: new Date() } });
    const report = await purge([t.urn], true);
    expect(report.applied).toBe(true);
    expect(await db.agentOrgGrant.count({ where: { agentId: t.id } })).toBe(0);
    expect((await db.session.findUniqueOrThrow({ where: { id: ended.id } })).agentId).toBeNull();
  });
});

describe('#5839 aliases', () => {
  it('removes the aliases that point at the purged Agent and memory, and keeps a same-URN alias of a live entity', async () => {
    const t = await tombstone();
    const live = await M.createAgent({}, { name: 'Alive', orgRef: org.urn }, orgAdmin);
    const stale = 'purge5839.example:old-name';
    await db.urnAlias.createMany({ data: [
      { urn: stale, entityType: 'AGENT', entityId: t.id, reason: 'RENAME' },
      { urn: `${stale}-system`, entityType: 'MEMORY', entityId: t.systemMemoryId, reason: 'RENAME' },
      { urn: stale, entityType: 'AGENT', entityId: live.id, reason: 'RENAME' },
    ] });
    const dry = await purge([t.urn]);
    expect(kinds(dry.targets[0].removes)).toMatchObject({ AGENT_ALIAS: 1, MEMORY_ALIAS: 1 });
    await purge([t.urn], true);
    expect(await db.urnAlias.count({ where: { entityId: { in: [t.id, t.systemMemoryId] } } })).toBe(0);
    expect(await db.urnAlias.findMany({ where: { urn: stale }, select: { entityId: true } })).toEqual([{ entityId: live.id }]);
  });
});

describe('#5839 the hard-delete trace (ruling 0063)', () => {
  it('an edge from a node in another memory into the purged system memory leaves a NodeEdgeRemoval on its source', async () => {
    const t = await tombstone();
    const other = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:other`, name: 'other', class: 'knowledge' } });
    const source = await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'src', name: 'src' } });
    const target = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'tgt', name: 'tgt' } });
    const inner = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'inner', name: 'inner' } });
    const e = await db.edge.create({ data: { id: generateId(), memoryId: other.id, loc: 'src:to-tgt', sourceId: source.id, targetId: target.id, name: 'depends_on' } });
    await db.edge.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'inner:to-tgt', sourceId: inner.id, targetId: target.id, name: 'depends_on' } });
    await purge([t.urn], true);
    const traces = await db.nodeEdgeRemoval.findMany({});
    expect(traces).toHaveLength(1); // the edge inside the purged memory goes with its source: no trace
    expect(traces[0]).toMatchObject({ sourceId: source.id, edgeId: e.id, targetId: target.id, targetMemoryId: t.systemMemoryId, reason: 'TARGET_HARD_DELETED', removedBy: platformAdminId });
  });
});

/** How many backends of this database wait on a row or transaction lock. */
async function lockWaiters(): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  return Number(n);
}

/** Two tombstones that import each other: the grants the import rows require, revoked (they block nothing). */
async function importEachOther(a: Tomb, b: Tomb) {
  for (const [parent, imported] of [[a, b], [b, a]] as const) {
    await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: imported.id, revokedAt: new Date() } });
    await db.agentImport.create({ data: { parentAgentId: parent.id, importedAgentId: imported.id, position: 0, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: imported.id } });
  }
}

describe('#5839 the blind seat on #6449', () => {
  it('F1: a URN that stops being the row\'s canonical URN before the lock is refused (CONFLICT), never purged at its new URN', async () => {
    const t = await tombstone();
    const renamed = `${org.urn}:renamed-${t.slug}`;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    // The holder takes the Agent row as a rename would, lets the purge resolve the old URN and park on the lock, then renames.
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${t.id} FOR UPDATE`;
      locked();
      await held;
      await tx.agent.update({ where: { id: t.id }, data: { urn: renamed } });
    }, { timeout: 30_000 });
    let outcome: Promise<unknown> | undefined;
    let waiting = 0;
    try {
      await lockTaken;
      outcome = purge([t.urn], true).then((r) => r, (e: any) => e);
      for (let i = 0; i < 120 && waiting < 1; i++) {
        waiting = await lockWaiters();
        if (waiting < 1) await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      release();
      await holder;
    }
    expect(waiting).toBe(1);
    expect((await outcome as any)?.extensions?.code).toBe('CONFLICT');
    expect(await db.agent.count({ where: { id: t.id } })).toBe(1);
  }, 20_000);

  it('F3: a system memory two named tombstones share is counted once and removed once; the apply succeeds', async () => {
    const t = await tombstone();
    const u = await tombstone();
    await db.agent.update({ where: { id: u.id }, data: { systemMemoryId: t.systemMemoryId } });
    const dry = await purge([t.urn, u.urn]);
    expect(dry.targets.every((x: any) => x.purgeable)).toBe(true);
    const memoryCounts = dry.targets.map((x: any) => kinds(x.removes).SYSTEM_MEMORY ?? 0);
    expect(memoryCounts).toEqual([1, 0]);
    const report = await purge([t.urn, u.urn], true);
    expect(report.applied).toBe(true);
    expect(await db.agent.count({ where: { id: { in: [t.id, u.id] } } })).toBe(0);
    expect(await db.memory.count({ where: { id: t.systemMemoryId } })).toBe(0);
  });

  // #6631: the persisted audit of the F3 case, and the sentence that explains it to a reader of the report contract.
  it.each([['in creation order', false], ['in reverse creation order', true]])(
    'F3b (#6631): named %s, the audit names the shared system memory under both Agents; only the first NAMED carries its counts',
    async (_label, reversed) => {
      const t = await tombstone();
      const u = await tombstone();
      await db.agent.update({ where: { id: u.id }, data: { systemMemoryId: t.systemMemoryId } });
      // "First named" is the order of the input, not the order of the ids: the reversed call names u first.
      const [first, second] = reversed ? [u, t] : [t, u];
      const refs = [first.urn, second.urn];
      const dry = await purge(refs);
      expect(dry.targets.map((x: any) => kinds(x.removes).SYSTEM_MEMORY ?? 0)).toEqual([1, 0]);
      const report = await purge(refs, true);
      const [audit] = await db.$queryRaw<Array<{ removed: any[] }>>`SELECT removed FROM agent_purge_audits WHERE id = ${report.auditId}`;
      expect(audit.removed.map((r: any) => r.agentId)).toEqual([first.id, second.id]);
      expect(audit.removed.map((r: any) => r.systemMemoryId)).toEqual([t.systemMemoryId, t.systemMemoryId]);
      expect(audit.removed.map((r: any) => r.systemMemoryUrn)).toEqual([t.systemMemoryUrn, t.systemMemoryUrn]);
      expect(audit.removed.map((r: any) => kinds(r.removed).SYSTEM_MEMORY ?? 0)).toEqual([1, 0]);
      // The report's targets say the same: both name the memory by id and URN, the second counts none of it.
      expect(report.targets.map((x: any) => x.systemMemoryId)).toEqual([t.systemMemoryId, t.systemMemoryId]);
      expect(report.targets.map((x: any) => x.systemMemoryUrn)).toEqual([t.systemMemoryUrn, t.systemMemoryUrn]);
    },
  );

  it('F3c (#6631): the contract of purgeDeletedAgents says a shared system memory is counted once, under the first named Agent', () => {
    const field = buildSchema(typeDefs).getMutationType()!.getFields().purgeDeletedAgents;
    const text = (field.description ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('When named Agents share a system memory');
    expect(text).toContain('counted once, under the first named Agent');
    expect(text).toContain('each target still names that memory');
  });

  it('F4: an edge another memory owns into the purged memory is counted (dry run and audit) and removed, once per call', async () => {
    const t = await tombstone();
    const u = await tombstone();
    const other = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:other`, name: 'other', class: 'knowledge' } });
    const src = await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'src', name: 'src' } });
    const inT = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'in-t', name: 'in-t' } });
    const inU = await db.node.create({ data: { id: generateId(), memoryId: u.systemMemoryId, loc: 'in-u', name: 'in-u' } });
    await db.edge.create({ data: { id: generateId(), memoryId: other.id, loc: 'src:to-t', sourceId: src.id, targetId: inT.id, name: 'depends_on' } });
    await db.edge.create({ data: { id: generateId(), memoryId: other.id, loc: 'src:from-t', sourceId: inT.id, targetId: src.id, name: 'depends_on' } });
    // owned by the third memory, from t's memory into u's: one edge, counted with u (its target's memory)
    await db.edge.create({ data: { id: generateId(), memoryId: other.id, loc: 'src:t-to-u', sourceId: inT.id, targetId: inU.id, name: 'depends_on' } });
    const dry = await purge([t.urn, u.urn]);
    const [ct, cu] = dry.targets.map((x: any) => kinds(x.removes).INCOMING_EDGE ?? 0);
    expect([ct, cu]).toEqual([2, 1]);
    const report = await purge([t.urn, u.urn], true);
    expect(await db.edge.count({ where: { memoryId: other.id } })).toBe(0);
    const [audit] = await db.$queryRaw<Array<{ removed: any }>>`SELECT removed FROM agent_purge_audits WHERE id = ${report.auditId}`;
    expect(audit.removed.map((r: any) => kinds(r.removed).INCOMING_EDGE ?? 0)).toEqual([2, 1]);
  });

  it('F5: two named tombstones that import each other are purgeable in a dry run and removed by an apply', async () => {
    const a = await tombstone();
    const b = await tombstone();
    await importEachOther(a, b);
    const dry = await purge([a.urn, b.urn]);
    expect(dry.targets.map((x: any) => x.purgeable)).toEqual([true, true]);
    const report = await purge([a.urn, b.urn], true);
    expect(report.applied).toBe(true);
    expect(await db.agent.count({ where: { id: { in: [a.id, b.id] } } })).toBe(0);
    expect(await db.agentImport.count({ where: { OR: [{ parentAgentId: { in: [a.id, b.id] } }, { importedAgentId: { in: [a.id, b.id] } }] } })).toBe(0);
  });

  it('F8: the authorization refusal comes before any read: a database that fails on access is never touched', async () => {
    const touched: string[] = [];
    const trap: any = new Proxy({}, { get: (_t, prop) => { touched.push(String(prop)); throw new Error(`database touched: ${String(prop)}`); } });
    const err = await refusal(purge([generateId()], true, { db: trap, userId: platformAdminId, roles: [] } as unknown as Context));
    expect(err?.extensions?.code).toBe('FORBIDDEN');
    expect(touched).toEqual([]);
  });

  it('F8: empty, blank and oversized lists are BAD_USER_INPUT and write nothing', async () => {
    const t = await tombstone();
    const before = await snapshot();
    for (const refs of [[], ['   '], [t.urn, ''], Array.from({ length: 51 }, () => generateId())]) {
      expect((await refusal(purge(refs, true)))?.extensions?.code).toBe('BAD_USER_INPUT');
    }
    expect(await snapshot()).toEqual(before);
  });

  it('F8: an id and the canonical URN of one Agent are one target (the first ref kept)', async () => {
    const t = await tombstone();
    const report = await purge([t.id, t.urn]);
    expect(report.targets.map((x: any) => x.ref)).toEqual([t.id]);
  });

  it('F8: an alias names nothing: NOT_FOUND, and the Agent it forwards to is untouched', async () => {
    const t = await tombstone();
    const alias = `${org.urn}:old-${t.slug}`;
    await db.urnAlias.create({ data: { urn: alias, entityType: 'AGENT', entityId: t.id, reason: 'RENAME' } });
    const dry = await purge([alias]);
    expect(dry.targets[0]).toMatchObject({ ref: alias, agentId: null, purgeable: false, blockers: [{ kind: 'NOT_FOUND', count: 1 }] });
    expect((await refusal(purge([alias], true)))?.extensions?.code).toBe('AGENT_PURGE_REFUSED');
    expect(await db.agent.count({ where: { id: t.id } })).toBe(1);
  });
});

describe('#5839 F6: deleteAgentTombstone names only what it knows', () => {
  it('a Restrict key other than the Worker casting is rethrown, never answered as worker_casting', async () => {
    const a = await tombstone();
    const b = await tombstone();
    await importEachOther(a, b);
    await expect(deleteAgentTombstone(db, a.id)).rejects.toMatchObject({ code: 'P2003' });
  });

  it('a Worker casting is worker_casting; a row already gone is absent, not install_memory', async () => {
    const t = await tombstone();
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: t.id, name: 'Wren', slug: 'wren' } });
    expect(await deleteAgentTombstone(db, t.id)).toBe('worker_casting');
    expect(await deleteAgentTombstone(db, generateId())).toBe('absent');
  });
});

describe('#5839 the local seat on #6449: F2, every row that cascades with the memory is counted', () => {
  it('node embeddings, the node-total row and config default skips are in the dry run and the audit', async () => {
    const t = await tombstone();
    const node = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'embedded', name: 'embedded' } });
    await db.nodeEmbedding.create({ data: { nodeId: node.id, memoryId: t.systemMemoryId, kind: 'abstract', provider: 'p', model: 'm', dim: 768 } });
    await db.memoryConfigDefaultSkip.create({ data: { memoryId: t.systemMemoryId, role: 'task', field: 'authorTask' } });
    const dry = await purge([t.urn]);
    expect(kinds(dry.targets[0].removes)).toMatchObject({ NODE_EMBEDDING: 1, MEMORY_NODE_TOTAL: 1, MEMORY_CONFIG_DEFAULT_SKIP: 1 });
    const report = await purge([t.urn], true);
    const [audit] = await db.$queryRaw<Array<{ removed: any }>>`SELECT removed FROM agent_purge_audits WHERE id = ${report.auditId}`;
    expect(kinds(audit.removed[0].removed)).toMatchObject({ NODE_EMBEDDING: 1, MEMORY_NODE_TOTAL: 1, MEMORY_CONFIG_DEFAULT_SKIP: 1 });
    expect(await db.nodeEmbedding.count({ where: { memoryId: t.systemMemoryId } })).toBe(0);
  });

  // #6592: the purge deletes the markers of the removed nodes itself (`node_edge_marks` has no foreign key, #6483); the marker of a source outside the purged memory stays.
  it('the edge markers of the removed nodes are in the dry run, the apply report and the audit', async () => {
    const t = await tombstone();
    const other = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:other`, name: 'other', class: 'knowledge' } });
    const outside = await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'src', name: 'src' } });
    const peer = await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'peer', name: 'peer' } });
    await db.edge.create({ data: { id: generateId(), memoryId: other.id, loc: 'src:to-peer', sourceId: outside.id, targetId: peer.id, name: 'depends_on' } });
    const target = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'tgt', name: 'tgt' } });
    const inner = await db.node.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'inner', name: 'inner' } });
    await db.edge.create({ data: { id: generateId(), memoryId: other.id, loc: 'src:to-tgt', sourceId: outside.id, targetId: target.id, name: 'depends_on' } });
    await db.edge.create({ data: { id: generateId(), memoryId: t.systemMemoryId, loc: 'inner:to-tgt', sourceId: inner.id, targetId: target.id, name: 'depends_on' } });
    expect(await db.nodeEdgeMark.count({ where: { nodeId: { in: [outside.id, inner.id] } } })).toBe(2);

    const dry = await purge([t.urn]);
    expect(kinds(dry.targets[0].removes)).toMatchObject({ NODE_EDGE_MARK: 1 });
    const report = await purge([t.urn], true);
    expect(kinds(report.targets[0].removes)).toMatchObject({ NODE_EDGE_MARK: 1 });
    const [audit] = await db.$queryRaw<Array<{ removed: any }>>`SELECT removed FROM agent_purge_audits WHERE id = ${report.auditId}`;
    expect(kinds(audit.removed[0].removed)).toMatchObject({ NODE_EDGE_MARK: 1 });
    expect(await db.nodeEdgeMark.count({ where: { nodeId: inner.id } })).toBe(0);
    expect(await db.nodeEdgeMark.count({ where: { nodeId: outside.id } })).toBe(1);
  });
});

describe('#5839 the blind delta on #6449', () => {
  it('F1: a system-memory pointer that changes while the purge waits for the Agent lock is refused (CONFLICT); the old memory keeps its aliases', async () => {
    const t = await tombstone();
    const alias = `${org.urn}:old-${t.slug}-system`;
    await db.urnAlias.create({ data: { urn: alias, entityType: 'MEMORY', entityId: t.systemMemoryId, reason: 'RENAME' } });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${t.id} FOR UPDATE`;
      locked();
      await held;
      await tx.agent.update({ where: { id: t.id }, data: { systemMemoryId: null } });
    }, { timeout: 30_000 });
    let outcome: Promise<unknown> | undefined;
    let waiting = 0;
    try {
      await lockTaken;
      outcome = purge([t.urn], true).then((r) => r, (e: any) => e);
      for (let i = 0; i < 120 && waiting < 1; i++) {
        waiting = await lockWaiters();
        if (waiting < 1) await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      release();
      await holder;
    }
    expect(waiting).toBe(1);
    expect((await outcome as any)?.extensions?.code).toBe('CONFLICT');
    expect(await db.urnAlias.count({ where: { urn: alias } })).toBe(1);
    expect(await db.memory.count({ where: { id: t.systemMemoryId } })).toBe(1);
  }, 20_000);

  it('F2: BASE_CYCLE goes only to the loop members, not to an Agent that extends one nor to an unrelated target', async () => {
    const a = await tombstone();
    const b = await tombstone();
    const child = await tombstone();
    const free = await tombstone();
    // A stored base loop cannot be written (agent_base_guard), so the pin turns the guard off for its own writes.
    await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
      await tx.agent.update({ where: { id: a.id }, data: { extendsAgentId: b.id } });
      await tx.agent.update({ where: { id: b.id }, data: { extendsAgentId: a.id } });
      await tx.agent.update({ where: { id: child.id }, data: { extendsAgentId: a.id } });
    });
    try {
      const dry = await purge([a.urn, b.urn, child.urn, free.urn]);
      const byRef = Object.fromEntries(dry.targets.map((x: any) => [x.ref, kinds(x.blockers)]));
      expect(byRef[a.urn]).toMatchObject({ BASE_CYCLE: 1 });
      expect(byRef[b.urn]).toMatchObject({ BASE_CYCLE: 1 });
      // The child goes before its base, so the order places it: the loop holds up its members only.
      expect(byRef[child.urn].BASE_CYCLE).toBeUndefined();
      expect(byRef[free.urn].BASE_CYCLE).toBeUndefined();
    } finally {
      // Undo the loop even when an assertion fails, so no stored loop reaches a later test or the teardown.
      await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
        await tx.agent.updateMany({ where: { id: { in: [a.id, b.id, child.id] } }, data: { extendsAgentId: null } });
      });
    }
  });

  it('F1 (second delta): an id first and then the URN of one Agent: a rename before the lock is still refused (CONFLICT)', async () => {
    const t = await tombstone();
    const renamed = `${org.urn}:renamed-${t.slug}`;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${t.id} FOR UPDATE`;
      locked();
      await held;
      await tx.agent.update({ where: { id: t.id }, data: { urn: renamed } });
    }, { timeout: 30_000 });
    let outcome: Promise<unknown> | undefined;
    let waiting = 0;
    try {
      await lockTaken;
      // The id comes first, so the URN ref is the duplicate: its check under the lock must still run.
      outcome = purge([t.id, t.urn], true).then((r) => r, (e: any) => e);
      for (let i = 0; i < 120 && waiting < 1; i++) {
        waiting = await lockWaiters();
        if (waiting < 1) await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      release();
      await holder;
    }
    expect(waiting).toBe(1);
    expect((await outcome as any)?.extensions?.code).toBe('CONFLICT');
    expect(await db.agent.count({ where: { id: t.id } })).toBe(1);
  }, 20_000);
});
