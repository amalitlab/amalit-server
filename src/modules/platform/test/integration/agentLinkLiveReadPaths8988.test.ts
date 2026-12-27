/**
 * #8988 (Arden F1 of #8984): the remaining reads of an Agent's links (`agent_memory_items`) leave out a memory of a
 * soft-deleted organization, as `Agent.memoryItems` (#8736) and the three paths of #8847 do: the installed Apps' Agent
 * links, the upload target, a clone's copy and its blockers (cor:api:140:03). The memory itself is live (`deleted_at`
 * null): only its organization is deleted, so a filter on `memory.deletedAt` alone lets it through. Each case first
 * shows the path reads the link while the organization is live. The upload target takes only a link of the Agent's own
 * tenant (#1349), so its organization is the one deleted there.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { cleanDb, createDbAppAgent } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { createDbAppWithKey } from '../appWithKey.js';
import { loadAppInstallationPage } from '../../lib/appInstallations.js';
import { resolveAssetTargetMemoryId } from '../../api/graphql/schema/resolvers.helpers.agentAsset.js';
import { cloneAgent } from '../../lib/agentClone/cloneAgent.js';
import { cloneBlockers } from '../../lib/agentClone/blockers.js';

let homeOrg: { id: string; urn: string };
let foreignOrg: { id: string; urn: string };
let admin: string;
let agentId: string;
let appId: string;
let home: string;
let foreign: string;

const ctxFor = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const M = resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<any>>;
const org = async (urn: string) => {
  const id = generateId();
  await db.organization.create({ data: { id, name: urn, urn } });
  return { id, urn };
};
const memory = async (o: { id: string; urn: string }, name: string, extra: Record<string, unknown> = {}) =>
  (await db.memory.create({
    data: { id: generateId(), organizationId: o.id, urn: `${o.urn}:${name}`, name, class: 'knowledge', visibility: 'PUBLIC', ...extra } as never,
  })).id;
const deleteOrg = (o: { id: string }) => db.organization.update({ where: { id: o.id }, data: { deletedAt: new Date() } });

/** A source Agent of `homeOrg` that a stranger (an admin of the foreign org) may clone: PUBLIC, with a system memory. */
const sourceAgent = async () => {
  const systemMemoryId = await memory(homeOrg, 'src-system', { class: 'system', visibility: undefined });
  const id = generateId();
  await db.agent.create({ data: { id, organizationId: homeOrg.id, urn: `${homeOrg.urn}:src`, name: 'src', systemMemoryId, visibility: 'PUBLIC' } as never });
  await db.node.create({ data: { id: generateId(), memoryId: systemMemoryId, loc: 'a', name: 'a', nodeType: 'page', content: 'v1' } as never });
  return { id, urn: `${homeOrg.urn}:src` };
};

beforeEach(async () => {
  await cleanDb(db);
  homeOrg = await org('home8988.example');
  foreignOrg = await org('foreign8988.example');
  admin = generateId();
  await db.user.create({ data: { id: admin, email: `adm-${admin}@x.test`, handle: `adm${admin.slice(-6)}`.toLowerCase() } });
  await db.orgMember.create({ data: { organizationId: foreignOrg.id, userId: admin, role: 'ADMIN' } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: homeOrg.id, urn: 'home8988.example:a', name: 'a' } as never })).id;
  appId = (await createDbAppWithKey(db, 'app8988', homeOrg.id)).app.id;
  await createDbAppAgent(db, appId, agentId);
  home = await memory(homeOrg, 'home-knowledge');
  foreign = await memory(foreignOrg, 'foreign-public');
});

describe('#8988: the remaining Agent-link read paths leave out a memory of a deleted organization', () => {
  it('the installed Apps\' Agent links (loadAppInstallationPage, item 1)', async () => {
    for (const memoryId of [home, foreign]) await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read' } });
    const linked = async () => {
      const page = await loadAppInstallationPage(db, appId, true);
      return (page.installations.find((i) => i.agent.id === agentId)?.agent.memoryItems ?? []).map((l) => l.memoryId).sort();
    };
    expect(await linked()).toEqual([home, foreign].sort());
    await deleteOrg(foreignOrg);
    expect(await linked()).toEqual([home]);
  });

  it('the upload target (resolveAssetTargetMemoryId, item 2): a link into the Agent\'s own deleted organization is no target', async () => {
    const user = generateId();
    await db.user.create({ data: { id: user, email: `up-${user}@x.test`, handle: `up${user.slice(-6)}`.toLowerCase() } });
    await db.agentMemoryItem.create({ data: { agentId, memoryId: home, role: 'read-write' } });
    expect(await resolveAssetTargetMemoryId(db, agentId, user)).toEqual({ memoryId: home });
    await deleteOrg(homeOrg);
    await expect(resolveAssetTargetMemoryId(db, agentId, user)).rejects.toThrow(/NO_TARGET_MEMORY/);
  });

  it('a clone does not copy a link to a memory of a deleted organization (item 3)', async () => {
    const src = await sourceAgent();
    await db.agentMemoryItem.create({ data: { agentId: src.id, memoryId: foreign, role: 'read' } });
    await db.agentMemoryItem.create({ data: { agentId: src.id, memoryId: home, role: 'read' } });
    const cloneTo = async (slug: string) => {
      const out = await M.cloneAgent(null, { source: src.urn, target: foreignOrg.urn, slug }, ctxFor(admin));
      return {
        links: (await db.agentMemoryItem.findMany({ where: { agentId: out.id } })).map((l) => l.memoryId).sort(),
        audit: (await db.agentCloneAudit.findFirstOrThrow({ where: { newAgentId: out.id } })).linkCount,
      };
    };
    expect(await cloneTo('live')).toEqual({ links: [home, foreign].sort(), audit: 2 });
    await deleteOrg(foreignOrg);
    // The target organization is the deleted one here, so clone into the home organization instead.
    await db.orgMember.create({ data: { organizationId: homeOrg.id, userId: admin, role: 'ADMIN' } });
    const out = await M.cloneAgent(null, { source: src.urn, target: homeOrg.urn, slug: 'after' }, ctxFor(admin));
    expect((await db.agentMemoryItem.findMany({ where: { agentId: out.id } })).map((l) => l.memoryId)).toEqual([home]);
    expect((await db.agentCloneAudit.findFirstOrThrow({ where: { newAgentId: out.id } })).linkCount).toBe(1);
  });

  it('a link whose organization is deleted while the clone copies it is not kept: the clone retries without it (the fingerprint, item 3)', async () => {
    const src = await sourceAgent();
    await db.agentMemoryItem.create({ data: { agentId: src.id, memoryId: foreign, role: 'read' } });
    await db.orgMember.create({ data: { organizationId: homeOrg.id, userId: admin, role: 'ADMIN' } });
    const attempts: number[] = [];
    const out = await cloneAgent(ctxFor(admin), { source: src.urn, target: homeOrg.urn }, {
      afterCopy: async (attempt) => {
        attempts.push(attempt);
        if (attempt === 0) await deleteOrg(foreignOrg);
      },
    });
    expect(attempts).toEqual([0, 1]);
    expect(await db.agentMemoryItem.count({ where: { agentId: out.id } })).toBe(0);
  });

  it('the clone blockers do not name a link to a memory of a deleted organization (item 3)', async () => {
    const src = await sourceAgent();
    const encrypted = await memory(foreignOrg, 'sealed-foreign', { isEncrypted: true });
    await db.agentMemoryItem.create({ data: { agentId: src.id, memoryId: encrypted, role: 'read' } });
    const audience = { kind: 'org' as const, orgId: foreignOrg.id, ctx: ctxFor(admin) };
    expect(await cloneBlockers(db, src.id, audience)).toMatchObject([{ code: 'CLONE_LINKED_MEMORY_ENCRYPTED', subjects: [{ position: 0, name: 'sealed-foreign' }] }]);
    await deleteOrg(foreignOrg);
    expect(await cloneBlockers(db, src.id, audience)).toEqual([]);
  });

  it('the chat start loads the Agent without its links (item 4: no callee reads them, so the include is gone)', () => {
    const source = readFileSync(new URL('../../api/graphql/schema/resolvers.mutation.chat.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/memoryItems/);
  });
});
