/**
 * #6902 (QPF A, Holger 2026-12-16): the five doors that shape what an Agent's served instructions are made of refuse a
 * caller whose only claim is the platform ADMIN/OWNER role, as #6715's revision surface does (`requireAgentDefinitionAccess`):
 *   setAgentBase / amalit_agent_set_base, setAgentIndexRefs / amalit_agent_set_index_refs, publishAgentImport,
 *   removeAgentImport (no MCP twin), and cloneAgent's exemption for a non-PUBLIC source (no MCP twin).
 * The Agent's managers keep all five: the owning organization's ADMINs and OWNERs, and a person-owned Agent's owner.
 * Anyone may still clone a PUBLIC Agent wherever they may create one. `requireAgentAccess` itself is unchanged (Agent
 * deletion and AI-key clearing depend on it); a control below pins that a platform admin still deletes an Agent.
 *
 * Cast: Acme owns Agents R, R2 (both ORGANIZATION); Ana owns Agents N, N2 (no organization); Pat is a platform ADMIN and
 * Olga a platform OWNER, neither in Acme; Globex is a second organization whose ADMIN is Gus.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type User = { id: string; roles: string[] };
type Agent = { id: string; systemMemoryId: string };
let acme: { id: string; urn: string }, globex: { id: string; urn: string };
let ana: User, pat: User, olga: User, acmeAdmin: User, acmeOwner: User, gus: User;
let agentR: Agent, agentR2: Agent, agentN: Agent, agentN2: Agent;

const authOf = (u: User) => ({ userId: u.id, roles: u.roles, clientId: `user:${u.id}` }) as AuthContext;
const ctxOf = (u: User) => ({ db, ...authOf(u) }) as unknown as Context;
const mcp = (u: User) => createTestableMcpServer(authOf(u), { sessionId: `s6902-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const codeOf = (p: Promise<unknown>) =>
  p.then(() => 'NO_ERROR', (e: { code?: string; extensions?: { code?: string }; message?: string }) => e.extensions?.code ?? e.code ?? String(e.message ?? e));

const platformCallers = () => [['Pat (platform ADMIN)', pat], ['Olga (platform OWNER)', olga]] as const;
/** Each kind of Agent with the managers who keep the doors on it. */
const kinds = () => [
  ['R (org-owned)', agentR, agentR2, [['Acme ADMIN', acmeAdmin], ['Acme OWNER', acmeOwner]]],
  ['N (person-owned)', agentN, agentN2, [['Ana (owner)', ana]]],
] as const;

async function user(name: string, roles: string[] = ['READER']): Promise<User> {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as any } });
  return { id: row.id, roles };
}
const row = (a: Agent) => db.agent.findUniqueOrThrow({ where: { id: a.id }, select: { extendsAgentId: true, tasksIndexRef: true } });
const indexNode = (a: Agent) => db.node.create({ data: { id: generateId(), memoryId: a.systemMemoryId, loc: `tasks-${generateId().slice(-6).toLowerCase()}`, name: 'Tasks' } });
/** An index node in the caller's own memory: one they may read, so a refusal can only come from the Agent's gate. */
async function ownIndexNode(u: User) {
  const n = generateId().slice(-8).toLowerCase();
  const mem = await db.memory.create({ data: { id: generateId(), class: 'private', name: `own-${n}`, urn: `own6902-${n}.example:own`, userId: u.id, ownerUserId: u.id } });
  return db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'tasks', name: 'Tasks' } });
}
const edgeCount = (parent: Agent) => db.agentImport.count({ where: { parentAgentId: parent.id } });

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8).toLowerCase();
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme6902-${n}.example` }, select: { id: true, urn: true } });
  globex = await db.organization.create({ data: { id: generateId(), name: 'Globex', urn: `globex6902-${n}.example` }, select: { id: true, urn: true } });
  ana = await user('ana'); pat = await user('pat', ['ADMIN']); olga = await user('olga', ['OWNER']);
  acmeAdmin = await user('acme-admin'); acmeOwner = await user('acme-owner'); gus = await user('gus');
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: acmeAdmin.id, role: 'ADMIN' },
    { organizationId: acme.id, userId: acmeOwner.id, role: 'OWNER' },
    { organizationId: globex.id, userId: gus.id, role: 'ADMIN' },
  ] });
  const mk = async (args: Record<string, unknown>, who: User): Promise<Agent> => {
    const a = await M.createAgent({}, args, ctxOf(who));
    return { id: a.id, systemMemoryId: a.systemMemoryId };
  };
  agentR = await mk({ orgRef: acme.id, name: 'Agent R' }, acmeAdmin);
  agentR2 = await mk({ orgRef: acme.id, name: 'Agent R2' }, acmeAdmin);
  agentN = await mk({ name: 'Agent N' }, ana);
  agentN2 = await mk({ name: 'Agent N2' }, ana);
  await createDbAgentOrgGrant(db, acme.id, agentR2.id);
});

describe('#6902 setAgentBase and amalit_agent_set_base', () => {
  it('refuse the platform role alone on both kinds and change nothing; the Agent\'s managers set and clear the base', async () => {
    for (const [kind, agent, base, managers] of kinds()) {
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        expect(await codeOf(M.setAgentBase({}, { ref: agent.id, baseRef: base.id }, ctxOf(caller))), at).toBe('FORBIDDEN');
        expect(await mcp(caller).callToolText('amalit_agent_set_base', { agentRef: agent.id, baseRef: base.id }), at).toMatch(/FORBIDDEN/);
        expect((await row(agent)).extendsAgentId, at).toBeNull();
      }
      for (const [who, manager] of managers) {
        const at = `${kind}, ${who}`;
        expect((await M.setAgentBase({}, { ref: agent.id, baseRef: base.id }, ctxOf(manager))).extendsAgentId, at).toBe(base.id);
        expect(await mcp(manager).callToolText('amalit_agent_set_base', { agentRef: agent.id, baseRef: null }), at).not.toMatch(/FORBIDDEN/);
        expect((await row(agent)).extendsAgentId, at).toBeNull();
      }
    }
  });
});

describe('#6902 setAgentIndexRefs and amalit_agent_set_index_refs', () => {
  it('refuse the platform role alone on both kinds and change nothing; the Agent\'s managers set the pointer', async () => {
    for (const [kind, agent, , managers] of kinds()) {
      const target = await indexNode(agent);
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        const own = await ownIndexNode(caller);
        expect(await codeOf(M.setAgentIndexRefs({}, { ref: agent.id, tasksIndexRef: own.id }, ctxOf(caller))), at).toBe('FORBIDDEN');
        expect(await mcp(caller).callToolText('amalit_agent_set_index_refs', { agentRef: agent.id, tasksIndexRef: own.id }), at).toMatch(/FORBIDDEN/);
        expect((await row(agent)).tasksIndexRef, at).toBeNull();
      }
      for (const [who, manager] of managers) {
        const at = `${kind}, ${who}`;
        await M.setAgentIndexRefs({}, { ref: agent.id, tasksIndexRef: target.id }, ctxOf(manager));
        expect((await row(agent)).tasksIndexRef, at).toBe(target.id);
        expect(await mcp(manager).callToolText('amalit_agent_set_index_refs', { agentRef: agent.id, tasksIndexRef: null }), at).not.toMatch(/FORBIDDEN/);
        expect((await row(agent)).tasksIndexRef, at).toBeNull();
      }
    }
  });
});

describe('#6902 publishAgentImport and removeAgentImport (no MCP twin)', () => {
  it('refuse the platform role alone on both kinds and write nothing', async () => {
    for (const [kind, agent, imported] of kinds()) {
      for (const [who, caller] of platformCallers()) {
        const at = `${kind}, ${who}`;
        expect(await codeOf(M.publishAgentImport({}, { parentAgentRef: agent.id, importedAgentRef: imported.id, position: 0 }, ctxOf(caller))), at)
          .toBe('FORBIDDEN');
        expect(await codeOf(M.removeAgentImport({}, { parentAgentRef: agent.id, importedAgentRef: imported.id }, ctxOf(caller))), at)
          .toBe('FORBIDDEN');
        expect(await edgeCount(agent), at).toBe(0);
      }
    }
  });

  it('the org-owned Agent\'s ADMIN and OWNER publish and remove; a platform caller cannot remove what they published', async () => {
    for (const [who, manager] of [['Acme ADMIN', acmeAdmin], ['Acme OWNER', acmeOwner]] as const) {
      await M.publishAgentImport({}, { parentAgentRef: agentR.id, importedAgentRef: agentR2.id, position: 0 }, ctxOf(manager));
      expect(await edgeCount(agentR), who).toBe(1);
      for (const [p, caller] of platformCallers()) {
        expect(await codeOf(M.removeAgentImport({}, { parentAgentRef: agentR.id, importedAgentRef: agentR2.id }, ctxOf(caller))), `${who}, ${p}`)
          .toBe('FORBIDDEN');
      }
      expect(await edgeCount(agentR), who).toBe(1);
      expect(await M.removeAgentImport({}, { parentAgentRef: agentR.id, importedAgentRef: agentR2.id }, ctxOf(manager)), who).toBe(true);
      expect(await edgeCount(agentR), who).toBe(0);
    }
  });

  it('the person-owned Agent\'s owner passes the gate (whatever the import rules then answer)', async () => {
    expect(await codeOf(M.publishAgentImport({}, { parentAgentRef: agentN.id, importedAgentRef: agentN2.id, position: 0 }, ctxOf(ana))))
      .not.toBe('FORBIDDEN');
    expect(await codeOf(M.removeAgentImport({}, { parentAgentRef: agentN.id, importedAgentRef: agentN2.id }, ctxOf(ana)))).toBe('NO_ERROR');
  });
});

describe('#6902 cloneAgent (no MCP twin)', () => {
  const clones = () => db.agent.count({ where: { clonedFromAgentRef: { not: null } } });

  it('the platform role alone does not clone an organization\'s non-PUBLIC Agent into that organization; nothing is created', async () => {
    for (const [who, caller] of platformCallers()) {
      expect(await codeOf(M.cloneAgent({}, { source: agentR.id, target: acme.id, slug: `copy-${who.slice(0, 3).toLowerCase()}` }, ctxOf(caller))), who)
        .toBe('AGENT_NOT_PUBLIC');
    }
    expect(await clones()).toBe(0);
  });

  it('the source organization\'s ADMIN and OWNER clone it', async () => {
    for (const [who, manager] of [['Acme ADMIN', acmeAdmin], ['Acme OWNER', acmeOwner]] as const) {
      const copy = await M.cloneAgent({}, { source: agentR.id, target: acme.id, slug: `copy-${who.slice(-5).toLowerCase()}` }, ctxOf(manager));
      expect(copy.id, who).not.toBe(agentR.id);
    }
    expect(await clones()).toBe(2);
  });

  it('a PUBLIC Agent is still cloned by whoever may create an Agent in the target: a platform caller, another organization\'s ADMIN', async () => {
    await db.agent.update({ where: { id: agentR.id }, data: { visibility: 'PUBLIC' } });
    for (const [who, caller, target, slug] of [
      ['Pat (platform ADMIN) into Acme', pat, acme, 'pub-pat'],
      ['Olga (platform OWNER) into Globex', olga, globex, 'pub-olga'],
      ['Gus (Globex ADMIN) into Globex', gus, globex, 'pub-gus'],
    ] as const) {
      expect(await codeOf(M.cloneAgent({}, { source: agentR.id, target: target.id, slug }, ctxOf(caller))), who).toBe('NO_ERROR');
    }
    expect(await clones()).toBe(3);
  });
});

describe('#6902 the definition gate runs first: a platform caller learns nothing about the other ref', () => {
  it('an unknown imported Agent, an unknown index node and an unknown base all answer FORBIDDEN, not as not found', async () => {
    const unknownAgent = `${acme.urn}:no-such-agent-6902`;
    const unknownNode = generateId();
    for (const [who, caller] of platformCallers()) {
      expect(await codeOf(M.publishAgentImport({}, { parentAgentRef: agentR.id, importedAgentRef: unknownAgent, position: 0 }, ctxOf(caller))), who)
        .toBe('FORBIDDEN');
      expect(await codeOf(M.removeAgentImport({}, { parentAgentRef: agentR.id, importedAgentRef: unknownAgent }, ctxOf(caller))), who)
        .toBe('FORBIDDEN');
      expect(await codeOf(M.setAgentIndexRefs({}, { ref: agentR.id, tasksIndexRef: unknownNode }, ctxOf(caller))), who).toBe('FORBIDDEN');
      expect(await codeOf(M.setAgentBase({}, { ref: agentR.id, baseRef: unknownAgent }, ctxOf(caller))), who).toBe('FORBIDDEN');
    }
  });
});

describe('#6902 requireAgentAccess is unchanged: the platform role still deletes an Agent', () => {
  it('Pat deletes R2 (control: the doors above are refused by the definition gate, not by a narrowed requireAgentAccess)', async () => {
    expect(await codeOf(M.deleteAgent({}, { ref: agentR2.id }, ctxOf(pat)))).toBe('NO_ERROR');
  });
});
