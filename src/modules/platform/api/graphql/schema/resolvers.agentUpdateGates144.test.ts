/**
 * hadron-internal#144 (QUR A, Holger 2026-12-21; cor:dmo:050:13): `updateAgent` takes the definition gate
 * (`requireAgentDefinitionAccess`) for a change of an Agent's visibility TO PUBLIC, judged before its transaction and
 * again under the Agent's row lock against the visibility stored there. Every other change keeps the Agent-management
 * gate (`requireAgentAccess`), so a platform admin still takes an Agent out of public view. `createAgent` into an
 * organization at PUBLIC is the same act through the other door that writes visibility (Peter's scope ruling on
 * hadron-internal#144): it takes the definition gate for that organization, before anything is resolved or written.
 *
 * Cast: Acme owns Agent R (ORGANIZATION); Ana owns Agent N (PERSONAL); Pat is a platform ADMIN and Olga a platform
 * OWNER, neither in Acme; Acme's ADMIN and OWNER manage R.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const hooks: { afterResolve?: { ref: string; run: () => Promise<void> } } = {};
vi.mock('../../../lib/auth/readableAgentRef.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../../lib/auth/readableAgentRef.js')>();
  return {
    ...mod,
    resolveReadableAgentRef: async (...args: Parameters<typeof mod.resolveReadableAgentRef>) => {
      const out = await mod.resolveReadableAgentRef(...args);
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

type User = { id: string; roles: string[] };
let acme: { id: string };
let ana: User, pat: User, olga: User, acmeAdmin: User, acmeOwner: User;
let R: string, N: string;

const ctxOf = (u: User) => ({ db, userId: u.id, roles: u.roles, clientId: `user:${u.id}` }) as unknown as Context;
const codeOf = (p: Promise<unknown>) =>
  p.then(() => 'NO_ERROR', (e: { extensions?: { code?: string }; code?: string; message?: string }) => e.extensions?.code ?? e.code ?? String(e.message ?? e));
const stored = (id: string) => db.agent.findUniqueOrThrow({ where: { id }, select: { visibility: true, name: true, description: true } });
const platformCallers = () => [['Pat (platform ADMIN)', pat], ['Olga (platform OWNER)', olga]] as const;
const managers = () => [['Acme ADMIN', acmeAdmin], ['Acme OWNER', acmeOwner]] as const;

async function user(name: string, roles: string[] = ['READER']): Promise<User> {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as any } });
  return { id: row.id, roles };
}

beforeEach(async () => {
  await cleanDb(db);
  hooks.afterResolve = undefined;
  const n = generateId().slice(-8).toLowerCase();
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme144-${n}.example` }, select: { id: true } });
  ana = await user('ana'); pat = await user('pat', ['ADMIN']); olga = await user('olga', ['OWNER']);
  acmeAdmin = await user('acme-admin'); acmeOwner = await user('acme-owner');
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: acmeAdmin.id, role: 'ADMIN' },
    { organizationId: acme.id, userId: acmeOwner.id, role: 'OWNER' },
  ] });
  R = (await M.createAgent({}, { orgRef: acme.id, name: 'Agent R', visibility: 'ORGANIZATION' }, ctxOf(acmeAdmin))).id;
  N = (await M.createAgent({}, { name: 'Agent N' }, ctxOf(ana))).id;
});

describe('hadron-internal#144: updateAgent, visibility to PUBLIC', () => {
  it('is refused to the platform role alone, and nothing of the call is written', async () => {
    const before = await stored(R);
    expect(before.visibility).toBe('ORGANIZATION');
    for (const [who, caller] of platformCallers()) {
      expect(await codeOf(M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(M.updateAgent({}, { ref: R, visibility: 'PUBLIC', name: `renamed by ${who}`, description: 'changed' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await stored(R), who).toEqual(before);
    }
  });

  it('is refused to the platform role alone on a person-owned Agent too, ahead of its PERSONAL rule; its owner keeps that rule\'s answer', async () => {
    for (const [who, caller] of platformCallers()) {
      expect(await codeOf(M.updateAgent({}, { ref: N, visibility: 'PUBLIC' }, ctxOf(caller))), who).toBe('FORBIDDEN');
    }
    expect(await codeOf(M.updateAgent({}, { ref: N, visibility: 'PUBLIC' }, ctxOf(ana)))).toBe('BAD_USER_INPUT');
    expect((await stored(N)).visibility).toBe('PERSONAL');
  });

  it('is kept by the Agent\'s managers: the owning organization\'s ADMINs and OWNERs', async () => {
    for (const [who, manager] of managers()) {
      expect((await M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(manager))).visibility, who).toBe('PUBLIC');
      expect((await M.updateAgent({}, { ref: R, visibility: 'ORGANIZATION' }, ctxOf(manager))).visibility, who).toBe('ORGANIZATION');
    }
  });

  it('is judged against the visibility stored under the row lock: a PUBLIC read that a takedown narrowed is refused', async () => {
    await M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(acmeAdmin));
    // The resolved Agent still reads PUBLIC; a takedown commits before the transaction.
    hooks.afterResolve = { ref: R, run: async () => { await db.agent.update({ where: { id: R }, data: { visibility: 'ORGANIZATION' } }); } };
    expect(await codeOf(M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(pat)))).toBe('FORBIDDEN');
    expect(hooks.afterResolve).toBeUndefined();
    expect((await stored(R)).visibility).toBe('ORGANIZATION');
  });
});

describe('hadron-internal#144: what the platform role keeps on updateAgent', () => {
  it('takes a PUBLIC Agent out of public view (a takedown), and may name PUBLIC on an Agent already PUBLIC', async () => {
    await M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(acmeAdmin));
    for (const [who, caller] of platformCallers()) {
      expect((await M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(caller))).visibility, who).toBe('PUBLIC');
      expect((await M.updateAgent({}, { ref: R, visibility: 'ORGANIZATION' }, ctxOf(caller))).visibility, who).toBe('ORGANIZATION');
      await M.updateAgent({}, { ref: R, visibility: 'PUBLIC' }, ctxOf(acmeAdmin));
    }
  });

  it('edits the fields QPF A leaves to the Agent-management gate (name, description), naming a visibility that is not PUBLIC', async () => {
    for (const [who, caller] of platformCallers()) {
      const out = await M.updateAgent({}, { ref: R, name: `named by ${who}`, description: 'by the platform role', visibility: 'ORGANIZATION' }, ctxOf(caller));
      expect(out.name, who).toBe(`named by ${who}`);
      expect(out.visibility, who).toBe('ORGANIZATION');
    }
  });
});

describe('hadron-internal#144: createAgent into an organization at PUBLIC', () => {
  const acmeAgents = () => db.agent.count({ where: { organizationId: acme.id } });
  const knowledge = async () => (await M.createMemory({}, { orgRef: acme.id, name: `Acme knowledge ${generateId().slice(-6)}` }, ctxOf(acmeAdmin))).id as string;
  const memoryRow = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: { class: true, organizationId: true, urn: true } });

  it('is refused to the platform role alone, with or without a system memory of that organization, and nothing is written', async () => {
    const memory = await knowledge();
    const memBefore = await memoryRow(memory);
    const count = await acmeAgents();
    for (const [who, caller] of platformCallers()) {
      expect(await codeOf(M.createAgent({}, { orgRef: acme.id, name: `Public by ${who}`, visibility: 'PUBLIC' }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(M.createAgent({}, { orgRef: acme.id, name: `Promoted by ${who}`, visibility: 'PUBLIC', systemMemoryRef: memory }, ctxOf(caller))), who).toBe('FORBIDDEN');
    }
    expect(await acmeAgents()).toBe(count);
    expect(await memoryRow(memory)).toEqual(memBefore);
  });

  it('is refused before the system memory is resolved: a missing and an existing ref get the same answer', async () => {
    for (const [who, caller] of platformCallers()) {
      expect(await codeOf(M.createAgent({}, { orgRef: acme.id, name: 'X', visibility: 'PUBLIC', systemMemoryRef: 'no-such-memory' }, ctxOf(caller))), who).toBe('FORBIDDEN');
    }
  });

  it('is kept by the organization\'s ADMINs and OWNERs', async () => {
    for (const [who, manager] of managers()) {
      expect((await M.createAgent({}, { orgRef: acme.id, name: `Public by ${who}`, visibility: 'PUBLIC' }, ctxOf(manager))).visibility, who).toBe('PUBLIC');
      const memory = await knowledge();
      expect((await M.createAgent({}, { orgRef: acme.id, name: `Promoted by ${who}`, visibility: 'PUBLIC', systemMemoryRef: memory }, ctxOf(manager))).visibility, who).toBe('PUBLIC');
    }
  });

  it('leaves the platform role its create below PUBLIC (unchanged by #144)', async () => {
    for (const [who, caller] of platformCallers()) {
      expect((await M.createAgent({}, { orgRef: acme.id, name: `Org agent by ${who}`, visibility: 'ORGANIZATION' }, ctxOf(caller))).visibility, who).toBe('ORGANIZATION');
      expect((await M.createAgent({}, { orgRef: acme.id, name: `Default by ${who}` }, ctxOf(caller))).visibility, who).toBe('PERSONAL');
    }
  });
});
