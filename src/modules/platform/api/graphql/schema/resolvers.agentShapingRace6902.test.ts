/**
 * #6902 (QPF A): publishAgentImport, removeAgentImport and setAgentBase judge the caller twice, before their transaction and again
 * inside it, and both judgements are the definition gate (`requireAgentDefinitionAccess`). These pins stage the window
 * between the two: Pat holds the platform ADMIN role AND is an ADMIN of Acme, which owns R, so the first check admits
 * Pat as a manager; Acme then drops Pat (as a concurrent revoker would) before the transaction. Inside it Pat's only
 * claim is the platform role, which the definition gate refuses: nothing is written. The hook runs right after the
 * imported Agent's (or the base's) ref is resolved, which each door does after its first check and before its transaction.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const hooks: { afterResolve?: { ref: string; run: () => Promise<void> } } = {};
vi.mock('../../../lib/entityRef/agentRef.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../lib/entityRef/agentRef.js')>();
  return {
    ...mod,
    resolveAgentRef: async (...args: Parameters<typeof mod.resolveAgentRef>) => {
      const out = await mod.resolveAgentRef(...args);
      const hook = hooks.afterResolve;
      if (hook && args[1] === hook.ref) {
        hooks.afterResolve = undefined;
        await hook.run();
      }
      return out;
    },
  };
});

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let acme: { id: string }, pat: string, acmeAdmin: string, R: string, R2: string;
const ctxOf = (userId: string, roles: string[]) => ({ db, userId, roles, clientId: `user:${userId}` }) as unknown as Context;
const patCtx = () => ctxOf(pat, ['ADMIN']);
const codeOf = (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: { extensions?: { code?: string }; code?: string }) => e.extensions?.code ?? e.code ?? String(e));
const edges = () => db.agentImport.count({ where: { parentAgentId: R } });
const dropPatFromAcme = () => ({ ref: R2, run: async () => { await db.orgMember.deleteMany({ where: { organizationId: acme.id, userId: pat } }); } });

beforeEach(async () => {
  await cleanDb(db);
  hooks.afterResolve = undefined;
  const n = generateId().slice(-8).toLowerCase();
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme6902r-${n}.example` }, select: { id: true } });
  pat = (await db.user.create({ data: { id: generateId(), name: 'pat', handle: `pat6902-${n}`, roles: ['ADMIN'] } })).id;
  acmeAdmin = (await db.user.create({ data: { id: generateId(), name: 'adm', handle: `adm6902-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: pat, role: 'ADMIN' },
    { organizationId: acme.id, userId: acmeAdmin, role: 'ADMIN' },
  ] });
  R = (await M.createAgent({}, { orgRef: acme.id, name: 'Agent R' }, ctxOf(acmeAdmin, ['READER']))).id;
  R2 = (await M.createAgent({}, { orgRef: acme.id, name: 'Agent R2' }, ctxOf(acmeAdmin, ['READER']))).id;
  await createDbAgentOrgGrant(db, acme.id, R2);
});

describe('#6902 publishAgentImport re-judges inside its transaction with the definition gate', () => {
  it('control: Pat, a platform ADMIN who is also an Acme ADMIN, publishes', async () => {
    expect(await codeOf(M.publishAgentImport({}, { parentAgentRef: R, importedAgentRef: R2, position: 0 }, patCtx()))).toBe('NO_ERROR');
    expect(await edges()).toBe(1);
  });

  it('Pat, dropped from Acme after the first check, is refused inside the transaction on the platform role alone; nothing is written', async () => {
    hooks.afterResolve = dropPatFromAcme();
    expect(await codeOf(M.publishAgentImport({}, { parentAgentRef: R, importedAgentRef: R2, position: 0 }, patCtx()))).toBe('FORBIDDEN');
    expect(hooks.afterResolve).toBeUndefined();
    expect(await edges()).toBe(0);
  });
});

describe('#6902 removeAgentImport re-judges inside its transaction with the definition gate', () => {
  beforeEach(async () => {
    await M.publishAgentImport({}, { parentAgentRef: R, importedAgentRef: R2, position: 0 }, ctxOf(acmeAdmin, ['READER']));
  });

  it('control: Pat, a platform ADMIN who is also an Acme ADMIN, removes', async () => {
    expect(await codeOf(M.removeAgentImport({}, { parentAgentRef: R, importedAgentRef: R2 }, patCtx()))).toBe('NO_ERROR');
    expect(await edges()).toBe(0);
  });

  it('Pat, dropped from Acme after the first check, is refused inside the transaction on the platform role alone; the edge stays', async () => {
    hooks.afterResolve = dropPatFromAcme();
    expect(await codeOf(M.removeAgentImport({}, { parentAgentRef: R, importedAgentRef: R2 }, patCtx()))).toBe('FORBIDDEN');
    expect(hooks.afterResolve).toBeUndefined();
    expect(await edges()).toBe(1);
  });
});

describe('#6902 setAgentBase re-judges inside its transaction with the definition gate (Joran BLIND F1 on #7074)', () => {
  const baseOf = async () => (await db.agent.findUniqueOrThrow({ where: { id: R }, select: { extendsAgentId: true } })).extendsAgentId;

  it('control: Pat, a platform ADMIN who is also an Acme ADMIN, sets R\'s base', async () => {
    expect(await codeOf(M.setAgentBase({}, { ref: R, baseRef: R2 }, patCtx()))).toBe('NO_ERROR');
    expect(await baseOf()).toBe(R2);
  });

  it('Pat, dropped from Acme after the first check, is refused inside the transaction on the platform role alone; no base is set', async () => {
    hooks.afterResolve = dropPatFromAcme();
    expect(await codeOf(M.setAgentBase({}, { ref: R, baseRef: R2 }, patCtx()))).toBe('FORBIDDEN');
    expect(hooks.afterResolve).toBeUndefined();
    expect(await baseOf()).toBeNull();
  });

  // #7443 (seats of #7438: blind F1, local F1, QA F1): the two refusals inside the transaction that are not the gate. Each case
  // changes only the Agent row between the first check and the transaction, so only that refusal can stop the write.
  it('R moved to another organization Pat also manages after the first check: refused as an ownership change; no base is set', async () => {
    const beta = await db.organization.create({ data: { id: generateId(), name: 'Beta', urn: `beta7443-${generateId().slice(-8).toLowerCase()}.example` }, select: { id: true } });
    await db.orgMember.create({ data: { organizationId: beta.id, userId: pat, role: 'ADMIN' } });
    hooks.afterResolve = { ref: R2, run: async () => { await db.agent.update({ where: { id: R }, data: { organizationId: beta.id } }); } };
    await expect(M.setAgentBase({}, { ref: R, baseRef: R2 }, patCtx())).rejects.toThrow('Agent ownership changed; retry the operation');
    expect(hooks.afterResolve).toBeUndefined();
    expect(await baseOf()).toBeNull();
  });

  it('R soft-deleted after the first check: refused as an absent Agent; no base is set', async () => {
    hooks.afterResolve = { ref: R2, run: async () => { await db.agent.update({ where: { id: R }, data: { deletedAt: new Date() } }); } };
    expect(await codeOf(M.setAgentBase({}, { ref: R, baseRef: R2 }, patCtx()))).toBe('AGENT_NOT_FOUND');
    expect(hooks.afterResolve).toBeUndefined();
    expect(await baseOf()).toBeNull();
  });
});
