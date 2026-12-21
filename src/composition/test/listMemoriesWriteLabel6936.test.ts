/**
 * #6936 (spec FIT deltas 1-2; cor:dmo:050:13): hadron_list_memories labels every non-personal row with what a write
 * would do, for every caller, not only a platform ADMIN/OWNER: each listed label equals canWriteToMemory.
 *   Acme owns Agent R and a knowledge memory; Ana owns Agent N (no organization); the callers are Acme's ADMIN and OWNER,
 *   Acme's CONTRIBUTOR and READER, Ana, an App's ordinary member, and a platform ADMIN who manages nothing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory } from '../../modules/core/mcp/access-control.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
type User = { id: string; roles: string[] };

const authOf = (u: User) => ({ userId: u.id, roles: u.roles, clientId: `user:${u.id}` }) as AuthContext;
const ctxOf = (u: User) => ({ db, ...authOf(u) }) as unknown as Context;
const mcp = (auth: AuthContext) => createTestableMcpServer(auth, { sessionId: `lm-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const make = async (name: string, roles: string[] = ['READER']): Promise<User> => {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as any } });
  return { id: row.id, roles };
};

let acme: { id: string };
let admin: User, owner: User, contributor: User, reader: User, ana: User, pat: User, appMember: User;
let agentR: { id: string; systemMemoryId: string };
let agentN: { id: string; systemMemoryId: string };
let knowledge: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme-${generateId().toLowerCase()}.example` } });
  [admin, owner, contributor, reader, ana, pat, appMember] = [
    await make('admin'), await make('owner'), await make('contrib'), await make('reader'), await make('ana'), await make('pat', ['ADMIN']), await make('appmember'),
  ];
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: acme.id, userId: owner.id, role: 'OWNER' },
    { organizationId: acme.id, userId: contributor.id, role: 'CONTRIBUTOR' },
    { organizationId: acme.id, userId: reader.id, role: 'READER' },
    { organizationId: acme.id, userId: appMember.id, role: 'READER' },
  ] });
  const r = await M.createAgent({}, { orgRef: acme.id, name: 'Agent R' }, ctxOf(admin));
  agentR = { id: r.id, systemMemoryId: r.systemMemoryId };
  const n = await M.createAgent({}, { name: 'Agent N' }, ctxOf(ana));
  agentN = { id: n.id, systemMemoryId: n.systemMemoryId };
  knowledge = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'acme-k', urn: `${acme.id.toLowerCase()}:acme-k`, organizationId: acme.id, visibility: 'ORGANIZATION' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'Acme team', urn: `${acme.id.toLowerCase()}:team-6936` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agentR.id } });
  await db.appMember.create({ data: { appId: app.id, userId: appMember.id, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
  await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'READER' } });
});

const urnOf = async (id: string) => `hrn:mem:${(await db.memory.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn}`;

describe('#6936 hadron_list_memories: every label equals the write gate, for every caller', () => {
  it.each([
    ['Acme ADMIN', () => admin], ['Acme OWNER', () => owner], ['Acme CONTRIBUTOR', () => contributor], ['Acme READER', () => reader],
    ['Ana (owner of the person-owned Agent N)', () => ana], ['an App member', () => appMember], ['Pat (platform ADMIN, manages nothing)', () => pat],
  ])('%s', async (_who, pick) => {
    const caller = pick();
    const auth = authOf(caller);
    const listed = text(await mcp(auth).callTool('hadron_list_memories', {}));
    let checked = 0;
    for (const id of [agentR.systemMemoryId, agentN.systemMemoryId, knowledge.id]) {
      if (!(await canReadMemory(db, auth, id))) continue;
      const urn = await urnOf(id);
      const line = listed.split('\n').find((l) => l.includes(`**${urn}**`));
      expect(line, `${_who}: a readable memory is listed`).toBeTruthy();
      const want = (await canWriteToMemory(db, auth, id)) ? 'read-write' : 'read-only';
      expect(line, `${_who}: ${id}`).toMatch(new RegExp(`\\(${want}\\)$`));
      checked++;
    }
    expect(checked, `${_who} reads at least one memory`).toBeGreaterThan(0);
  });

  it('the managers are told read-write on the Agent system memory they manage (controls the write succeeds)', async () => {
    for (const [caller, agent] of [[admin, agentR], [owner, agentR], [ana, agentN]] as const) {
      const auth = authOf(caller);
      expect(await canWriteToMemory(db, auth, agent.systemMemoryId)).toBe(true);
      const listed = text(await mcp(auth).callTool('hadron_list_memories', {}));
      const urn = await urnOf(agent.systemMemoryId);
      const line = listed.split('\n').find((l) => l.includes(`**${urn}**`));
      expect(line).toMatch(/\(read-write\)$/);
    }
  });
});
