/**
 * The legacy arm of the chat-home choice counts a link only when the link confers something on the Agent's tenant
 * (`cappedLinkLevel`, the same rule `sharedChatKnowledgeMemoryIds` applies), and the single-memory and batched paths
 * agree. Fixtures are synthetic. Order stays (createdAt, id); a soft-deleted item and a deleted Agent still do not count.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Prisma } from '../../../generated/prisma/index.js';
import { legacyChatHomeAgents } from './chatHomeAgent.js';

const tag = () => generateId().slice(-8).toLowerCase();
const day = (n: number) => new Date(Date.UTC(2020, 0, n));

let orgA: string; // the tenant the chosen Agent belongs to
let orgB: string; // a foreign tenant
let orgMemory: string; // knowledge owned by orgA, visible to its organization only
let orgPublicMemory: string; // knowledge owned by orgA, public
let otherMemory: string; // a second memory, so the batched path has two to answer for

async function org(name: string) {
  return (await db.organization.create({ data: { name: `${name}-${tag()}`, urn: `lvl110.${name}.${tag()}` } })).id;
}
async function memory(organizationId: string | null, name: string, extra: Partial<Prisma.MemoryUncheckedCreateInput> = {}) {
  return (await db.memory.create({ data: { id: generateId(), organizationId, urn: `lvl110-${name}-${tag()}`, name, class: 'knowledge', ...extra } })).id;
}
async function agent(organizationId: string, name: string, n: number, extra: Partial<Prisma.AgentUncheckedCreateInput> = {}) {
  return db.agent.create({
    data: { id: generateId(), organizationId, urn: `lvl110-${name}-${tag()}`, name, systemMemoryId: `sys-${tag()}`, createdAt: day(n), ...extra },
  });
}
async function link(agentId: string, memoryId: string, extra: Partial<Prisma.AgentMemoryItemUncheckedCreateInput> = {}) {
  await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read', ...extra } });
}
/** Both paths, so each case is checked against the single-memory and the batched answer at once. */
async function choose(memoryId: string): Promise<{ single: string | null; batched: string | null }> {
  const single = (await legacyChatHomeAgents(db, [memoryId])).get(memoryId)?.id ?? null;
  const batched = (await legacyChatHomeAgents(db, [memoryId, otherMemory])).get(memoryId)?.id ?? null;
  return { single, batched };
}

beforeEach(async () => {
  await cleanDb(db);
  orgA = await org('a');
  orgB = await org('b');
  orgMemory = await memory(orgA, 'private-knowledge', { id: 'lvl110-org-memory', visibility: 'ORGANIZATION' });
  orgPublicMemory = await memory(orgA, 'public-knowledge', { visibility: 'PUBLIC' });
  otherMemory = await memory(orgA, 'other', { visibility: 'ORGANIZATION' });
});

describe('the legacy chat-home choice counts a link only when the cap admits it', () => {
  it('a link a foreign tenant holds on a non-public memory does not win, though it is older', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const own = await agent(orgA, 'own', 2);
    await link(foreign.id, orgMemory);
    await link(own.id, orgMemory);
    expect(await choose(orgMemory)).toEqual({ single: own.id, batched: own.id });
  });

  it('a memory whose only link is capped out has no Agent', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    await link(foreign.id, orgMemory);
    expect(await choose(orgMemory)).toEqual({ single: null, batched: null });
  });

  it('a link the cap admits still wins in order: the tenant itself, and a foreign tenant on a public memory', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const own = await agent(orgA, 'own', 2);
    await link(foreign.id, orgPublicMemory);
    await link(own.id, orgPublicMemory);
    expect(await choose(orgPublicMemory)).toEqual({ single: foreign.id, batched: foreign.id });
  });

  it('a role the cap does not grant confers nothing', async () => {
    const odd = await agent(orgA, 'odd-role', 1);
    const own = await agent(orgA, 'own', 2);
    await link(odd.id, orgMemory, { role: 'unknown-role' });
    await link(own.id, orgMemory);
    expect(await choose(orgMemory)).toEqual({ single: own.id, batched: own.id });
  });

  it('the order is (createdAt, id) among admitted links', async () => {
    const later = await agent(orgA, 'later', 5);
    const earlier = await agent(orgA, 'earlier', 3);
    await link(later.id, orgMemory);
    await link(earlier.id, orgMemory);
    expect(await choose(orgMemory)).toEqual({ single: earlier.id, batched: earlier.id });
  });

  it('a soft-deleted item and a deleted Agent do not count', async () => {
    const gone = await agent(orgA, 'gone-item', 1);
    const dead = await agent(orgA, 'dead-agent', 2, { deletedAt: new Date() });
    const own = await agent(orgA, 'own', 3);
    await link(gone.id, orgMemory, { deletedAt: new Date() });
    await link(dead.id, orgMemory);
    await link(own.id, orgMemory);
    expect(await choose(orgMemory)).toEqual({ single: own.id, batched: own.id });
  });

  it('two memories in one batch are each decided on their own links', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const own = await agent(orgA, 'own', 2);
    await link(foreign.id, orgMemory);
    await link(own.id, otherMemory);
    const got = await legacyChatHomeAgents(db, [orgMemory, otherMemory]);
    expect(got.get(orgMemory)?.id ?? null).toBeNull();
    expect(got.get(otherMemory)?.id).toBe(own.id);
  });

  it('a read-write link and a read link are both counted, and the own tenant is admitted directly', async () => {
    const writer = await agent(orgA, 'writer', 1);
    await link(writer.id, orgMemory, { role: 'read-write' });
    expect(await choose(orgMemory)).toEqual({ single: writer.id, batched: writer.id });
  });

  it('an Agent its owner user owns reaches a memory that user owns, and no other user-owned memory', async () => {
    const owner = (await db.user.create({ data: { handle: `lvl110-${tag()}` } })).id;
    const stranger = (await db.user.create({ data: { handle: `lvl110-${tag()}` } })).id;
    const userAgent = await agent(orgA, 'user-owned', 1, { organizationId: null, ownerUserId: owner });
    const mine = await memory(null, 'mine', { ownerUserId: owner });
    const theirs = await memory(null, 'theirs', { ownerUserId: stranger });
    await link(userAgent.id, mine);
    await link(userAgent.id, theirs);
    expect((await choose(mine)).single).toBe(userAgent.id);
    expect(await choose(theirs)).toEqual({ single: null, batched: null });
  });

  it('a group memory is not knowledge: a foreign tenant\'s read-write link on it confers nothing', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const group = await memory(orgA, 'group', { class: 'group', visibility: 'GROUP' });
    await link(foreign.id, group, { role: 'read-write' });
    expect(await choose(group)).toEqual({ single: null, batched: null });
  });

  it('equal createdAt falls back to the id, not to the order the rows were made in', async () => {
    // The first-created Agent has the higher id, so a read that drops the id tiebreak returns it and fails here.
    const higher = await agent(orgA, 'tie-high', 4, { id: 'lvl110-tie-b' });
    const lower = await agent(orgA, 'tie-low', 4, { id: 'lvl110-tie-a' });
    await link(higher.id, orgMemory);
    await link(lower.id, orgMemory);
    expect(await choose(orgMemory)).toEqual({ single: lower.id, batched: lower.id });
  });

  it('one Agent linked to two memories: each is decided on its own link, and a soft-deleted item in the batch is ignored', async () => {
    const both = await agent(orgA, 'both', 1);
    // The foreign memory sorts first by id as well as by creation, so the winning link is second in either order a read may use.
    const foreignMemory = await memory(orgB, 'foreign-owned', { id: 'lvl110-link-a', visibility: 'ORGANIZATION' });
    const deletedLinkMemory = await memory(orgA, 'deleted-link', { visibility: 'ORGANIZATION' });
    // The foreign link is made first and the winning link second, so a read of only the Agent's first link fails here.
    await link(both.id, foreignMemory);
    await link(both.id, deletedLinkMemory, { deletedAt: new Date() });
    await link(both.id, orgMemory);
    const got = await legacyChatHomeAgents(db, [orgMemory, foreignMemory, deletedLinkMemory]);
    expect(got.get(orgMemory)?.id).toBe(both.id);
    expect(got.has(foreignMemory)).toBe(false);
    expect(got.has(deletedLinkMemory)).toBe(false);
  });
});
