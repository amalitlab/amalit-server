/**
 * The legacy arm of the chat-home choice counts a link only when the link confers something on the Agent's tenant
 * (`cappedLinkLevel`, the same rule `sharedChatKnowledgeMemoryIds` applies), and the single-memory and batched paths
 * agree. Fixtures are synthetic. Order stays (createdAt, id); a soft-deleted item and a deleted Agent still do not count.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { legacyChatHomeAgents } from './chatHomeAgent.js';

const tag = () => generateId().slice(-8).toLowerCase();
const day = (n: number) => new Date(Date.UTC(2020, 0, n));

let orgA: string; // the tenant the chosen Agent belongs to
let orgB: string; // a foreign tenant
let memOfA: string; // knowledge owned by orgA, not public
let memOfAPublic: string; // knowledge owned by orgA, public
let other: string; // a second memory, so the batched path has two to answer for

async function org(name: string) {
  return (await db.organization.create({ data: { name: `${name}-${tag()}`, urn: `lvl110.${name}.${tag()}` } })).id;
}
async function memory(organizationId: string, name: string, extra: Record<string, unknown> = {}) {
  return (await db.memory.create({ data: { id: generateId(), organizationId, urn: `lvl110-${name}-${tag()}`, name, class: 'knowledge', ...extra } })).id;
}
async function agent(organizationId: string, name: string, n: number, extra: Record<string, unknown> = {}) {
  return db.agent.create({
    data: { id: generateId(), organizationId, urn: `lvl110-${name}-${tag()}`, name, systemMemoryId: `sys-${tag()}`, createdAt: day(n), ...extra },
  });
}
async function link(agentId: string, memoryId: string, extra: Record<string, unknown> = {}) {
  await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read', ...extra } });
}
/** Both paths, so each case is checked against the single-memory and the batched answer at once. */
async function choose(memoryId: string): Promise<{ single: string | null; batched: string | null }> {
  const single = (await legacyChatHomeAgents(db, [memoryId])).get(memoryId)?.id ?? null;
  const batched = (await legacyChatHomeAgents(db, [memoryId, other])).get(memoryId)?.id ?? null;
  return { single, batched };
}

beforeEach(async () => {
  await cleanDb(db);
  orgA = await org('a');
  orgB = await org('b');
  memOfA = await memory(orgA, 'private-knowledge', { visibility: 'ORGANIZATION' });
  memOfAPublic = await memory(orgA, 'public-knowledge', { visibility: 'PUBLIC' });
  other = await memory(orgA, 'other', { visibility: 'ORGANIZATION' });
});

describe('the legacy chat-home choice counts a link only when the cap admits it', () => {
  it('a link a foreign tenant holds on a non-public memory does not win, though it is older', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const own = await agent(orgA, 'own', 2);
    await link(foreign.id, memOfA);
    await link(own.id, memOfA);
    expect(await choose(memOfA)).toEqual({ single: own.id, batched: own.id });
  });

  it('a memory whose only link is capped out has no Agent', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    await link(foreign.id, memOfA);
    expect(await choose(memOfA)).toEqual({ single: null, batched: null });
  });

  it('a link the cap admits still wins in order: the tenant itself, and a foreign tenant on a public memory', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const own = await agent(orgA, 'own', 2);
    await link(foreign.id, memOfAPublic);
    await link(own.id, memOfAPublic);
    expect(await choose(memOfAPublic)).toEqual({ single: foreign.id, batched: foreign.id });
  });

  it('a role the cap does not grant confers nothing', async () => {
    const odd = await agent(orgA, 'odd-role', 1);
    const own = await agent(orgA, 'own', 2);
    await link(odd.id, memOfA, { role: 'unknown-role' });
    await link(own.id, memOfA);
    expect(await choose(memOfA)).toEqual({ single: own.id, batched: own.id });
  });

  it('the order is (createdAt, id) among admitted links', async () => {
    const later = await agent(orgA, 'later', 5);
    const earlier = await agent(orgA, 'earlier', 3);
    await link(later.id, memOfA);
    await link(earlier.id, memOfA);
    expect(await choose(memOfA)).toEqual({ single: earlier.id, batched: earlier.id });
  });

  it('a soft-deleted item and a deleted Agent do not count', async () => {
    const gone = await agent(orgA, 'gone-item', 1);
    const dead = await agent(orgA, 'dead-agent', 2, { deletedAt: new Date() });
    const own = await agent(orgA, 'own', 3);
    await link(gone.id, memOfA, { deletedAt: new Date() });
    await link(dead.id, memOfA);
    await link(own.id, memOfA);
    expect(await choose(memOfA)).toEqual({ single: own.id, batched: own.id });
  });

  it('two memories in one batch are each decided on their own links', async () => {
    const foreign = await agent(orgB, 'foreign', 1);
    const own = await agent(orgA, 'own', 2);
    await link(foreign.id, memOfA);
    await link(own.id, other);
    const got = await legacyChatHomeAgents(db, [memOfA, other]);
    expect(got.get(memOfA)?.id ?? null).toBeNull();
    expect(got.get(other)?.id).toBe(own.id);
  });
});
