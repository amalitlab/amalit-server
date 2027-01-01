/**
 * #9075 (the remainder of #8988): the reads of an Agent's links that RETURN a link or JUDGE what an Agent may publish leave out
 * a memory of a soft-deleted organization (`AGENT_LINK_MEMORY_LIVE`, cor:api:140:03, cor:acl:080:03): the Agent-of-a-chat pick,
 * the App's listed memories, and the two publish guards. A revocation does not: `revokeLinksForeignToTenant` sees every live
 * link row on purpose (a skipped link would stay live and grant access again if the organization were restored). The clone's
 * fingerprint's live predicate (its two columns are redundant by design: both are dropped together) and the plan's link list are pinned. The memory itself is live: only its organization is
 * deleted. Each filtered case first shows the read sees the link while the organization is live.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { cleanDb, createDbAppAgent } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { waitForLockWaiters } from '../../../../shared/test/lockWait.js';
import { createDbAppWithKey } from '../appWithKey.js';
import { legacyChatHomeAgents } from '../../lib/chatHomeAgent.js';
import { appOwnerKind } from '../../lib/ownerKinds/appOwner.js';
import { assertAgentPublicAllowed, revokeLinksForeignToTenant } from '../../lib/agentPublicCongruence.js';
import { cloneAgent } from '../../lib/agentClone/cloneAgent.js';

let homeOrg: { id: string; urn: string };
let foreignOrg: { id: string; urn: string };
let admin: string;
let agentId: string;
let appId: string;
let home: string;
let foreign: string;

const ctxFor = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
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
const link = (forAgent: string, memoryId: string, role = 'read') => db.agentMemoryItem.create({ data: { agentId: forAgent, memoryId, role } });
const agentOf = async (o: { id: string; urn: string }, slug: string, extra: Record<string, unknown> = {}) => {
  const systemMemoryId = await memory(o, `${slug}-system`, { class: 'system', visibility: undefined });
  const id = generateId();
  await db.agent.create({ data: { id, organizationId: o.id, urn: `${o.urn}:${slug}`, name: slug, systemMemoryId, ...extra } as never });
  await db.node.create({ data: { id: generateId(), memoryId: systemMemoryId, loc: 'a', name: 'a', nodeType: 'page', content: 'v1' } as never });
  return { id, urn: `${o.urn}:${slug}` };
};

beforeEach(async () => {
  await cleanDb(db);
  homeOrg = await org('home9075.example');
  foreignOrg = await org('foreign9075.example');
  admin = generateId();
  await db.user.create({ data: { id: admin, email: `adm-${admin}@x.test`, handle: `adm${admin.slice(-6)}`.toLowerCase() } });
  await db.orgMember.create({ data: { organizationId: homeOrg.id, userId: admin, role: 'ADMIN' } });
  agentId = (await agentOf(homeOrg, 'a')).id;
  appId = (await createDbAppWithKey(db, 'app9075', homeOrg.id)).app.id;
  await createDbAppAgent(db, appId, agentId);
  home = await memory(homeOrg, 'home-knowledge');
  foreign = await memory(foreignOrg, 'foreign-public');
});

describe('#9075: the reads that return a link leave out a memory of a deleted organization', () => {
  it('the Agent a chat memory belongs to (legacyChatHomeAgents: the pick and its links together)', async () => {
    await link(agentId, home);
    await link(agentId, foreign);
    const other = (await agentOf(homeOrg, 'only-foreign')).id;
    await link(other, foreign);
    const picked = async () => [...(await legacyChatHomeAgents(db, [home, foreign])).entries()].map(([m, a]) => `${m === home ? 'home' : 'foreign'}:${a.id === agentId ? 'a' : 'only-foreign'}`).sort();
    expect(await picked()).toEqual(['foreign:a', 'home:a'].sort());
    await deleteOrg(foreignOrg);
    // The Agent that has the live link still picks it; the foreign memory is picked by nobody (its links are not read).
    expect(await picked()).toEqual(['home:a']);
  });

  it('the App\'s listed memories (appOwner.listedMemories)', async () => {
    await link(agentId, home);
    await link(agentId, foreign);
    const listed = async () => (await appOwnerKind.context!.listedMemories!({ db, id: appId })).filter((id) => id === home || id === foreign).sort();
    expect(await listed()).toEqual([home, foreign].sort());
    await deleteOrg(foreignOrg);
    expect(await listed()).toEqual([home]);
  });
});

describe('#9075: the publish guards count a link only while its memory is live', () => {
  it('a read-write link (assertAgentPublicAllowed)', async () => {
    await link(agentId, foreign, 'read-write');
    await expect(assertAgentPublicAllowed(db, agentId)).rejects.toThrow(/read-write knowledge/);
    await deleteOrg(foreignOrg);
    await expect(assertAgentPublicAllowed(db, agentId)).resolves.toBeUndefined();
  });

  it('a non-public link (nonPublicLinkedMemories, through the same guard)', async () => {
    const orgOnly = await memory(foreignOrg, 'foreign-org-only', { visibility: 'ORGANIZATION' });
    await link(agentId, orgOnly);
    await expect(assertAgentPublicAllowed(db, agentId)).rejects.toThrow(/non-public/);
    await deleteOrg(foreignOrg);
    await expect(assertAgentPublicAllowed(db, agentId)).resolves.toBeUndefined();
  });
});

describe('#9075: a revocation sees every live link row', () => {
  it('revokeLinksForeignToTenant still revokes a foreign link to a memory of a soft-deleted organization (it is never filtered)', async () => {
    const orgOnly = await memory(foreignOrg, 'foreign-org-only', { visibility: 'ORGANIZATION' });
    const l = await link(agentId, orgOnly);
    await deleteOrg(foreignOrg);
    const revoked = await revokeLinksForeignToTenant(
      db,
      { id: orgOnly, organizationId: foreignOrg.id, ownerUserId: null, visibility: 'ORGANIZATION', class: 'knowledge', appId: null, userMemoryOfAgentId: null },
      null,
    );
    expect(revoked).toBe(1);
    expect((await db.agentMemoryItem.findUniqueOrThrow({ where: { id: l.id } })).deletedAt).not.toBeNull();
  });
});

describe('#9075: the clone fingerprint and plan', () => {
  const sourceWithForeignLink = async () => {
    const src = await agentOf(homeOrg, 'src', { visibility: 'PUBLIC' });
    await link(src.id, foreign);
    return src;
  };

  it('the fingerprint: an organization deleted between the baseline read and the copy makes the clone retry', async () => {
    const src = await sourceWithForeignLink();
    const attempts: number[] = [];
    const out = await cloneAgent(ctxFor(admin), { source: src.urn, target: homeOrg.urn }, {
      afterBaseline: async (attempt) => {
        attempts.push(attempt);
        if (attempt === 0) await deleteOrg(foreignOrg);
      },
    });
    // The copy (filtered) leaves the link out, so nothing it consumed is missing: only the fingerprint row can ask for the retry.
    // Its `links` hash and its `link_ids` list each carry the live predicate and the whole row is compared, so either alone
    // suffices: they are redundant by design, and a mutant that drops both is what this case kills.
    expect(attempts).toEqual([0, 1]);
    expect(await db.agentMemoryItem.count({ where: { agentId: out.id } })).toBe(0);
  });

  it('the plan\'s link list: an organization deleted after the plan was read and before the locks makes the clone read the plan again', async () => {
    const src = await sourceWithForeignLink();
    let release!: () => void;
    let held!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const heldP = new Promise<void>((r) => { held = r; });
    // Hold the target organization's authority anchor, so the clone (which has read its plan) queues on it, and change the world.
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'authorization:org'}), hashtext(${homeOrg.id}))`;
      held();
      await gate;
      await tx.$executeRaw`UPDATE organizations SET deleted_at = now() WHERE id = ${foreignOrg.id}`;
    }, { timeout: 30_000 });
    await heldP;
    const attempts: number[] = [];
    const op = cloneAgent(ctxFor(admin), { source: src.urn, target: homeOrg.urn }, { afterBaseline: async (attempt) => { attempts.push(attempt); } });
    try {
      await waitForLockWaiters(db, 1);
      release();
      await holder;
    } finally {
      release();
      await Promise.allSettled([holder]);
    }
    const out = await op;
    // The first attempt's plan named the link; the re-read under the locks does not: that attempt retries before its baseline.
    expect(attempts).toEqual([1]);
    expect(await db.agentMemoryItem.count({ where: { agentId: out.id } })).toBe(0);
  });
});
