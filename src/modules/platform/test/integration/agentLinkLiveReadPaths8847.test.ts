/**
 * #8847 item 6 (Rico F1 of #8796): the three read paths that walk an Agent's links (`appKeyListing`, `retrievalMemoryIds`,
 * `sharedChatKnowledgeMemoryIds`) leave out a memory of a soft-deleted organization, as `AGENT_LINK_MEMORY_LIVE` does on
 * `Agent.memoryItems` (#8736, cor:api:140:03). The memory itself is live (`deleted_at` null): only its organization is
 * deleted, so a filter on `memory.deletedAt` alone lets it through. Each case first shows the path reads it while the
 * organization is live.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { createDbAppWithKey } from '../appWithKey.js';
import { appKeyListing } from '../../lib/auth/appKeyListing.js';
import { retrievalMemoryIds } from '../../lib/chatRetrieval.js';
import { sharedChatKnowledgeMemoryIds } from '../../api/graphql/schema/chat-scope.js';

let homeOrg: string;
let foreignOrg: string;
let agentId: string;
let appId: string;
let caller: string;
let home: string;
let foreign: string;

const memory = async (organizationId: string, name: string) =>
  (await db.memory.create({
    data: { id: generateId(), organizationId, urn: `${name}.example:m`, name, class: 'knowledge', visibility: 'PUBLIC' },
  })).id;
const deleteForeignOrg = () => db.organization.update({ where: { id: foreignOrg }, data: { deletedAt: new Date() } });

beforeEach(async () => {
  await cleanDb(db);
  const org = async (name: string) => (await db.organization.create({ data: { id: generateId(), name, urn: `${name}.example` } })).id;
  homeOrg = await org('home8847');
  foreignOrg = await org('foreign8847');
  caller = (await db.user.create({ data: { id: generateId(), name: 'caller8847', handle: `caller-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: homeOrg, urn: 'home8847.example:a', name: 'a' } as never })).id;
  appId = (await createDbAppWithKey(db, 'app8847', homeOrg)).app.id;
  await createDbAppAgent(db, appId, agentId);
  home = await memory(homeOrg, 'home-knowledge8847');
  foreign = await memory(foreignOrg, 'foreign-public8847');
  for (const memoryId of [home, foreign]) await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read', retrieval: true } });
});

describe('#8847 item 6: the Agent-link read paths leave out a memory of a deleted organization', () => {
  it('appKeyListing', async () => {
    const ids = async () => ((await appKeyListing(db, appId, {}))?.memories ?? []).map((m) => (m as { id: string }).id).sort();
    expect(await ids()).toEqual([home, foreign].sort());
    await deleteForeignOrg();
    expect(await ids()).toEqual([home]);
  });

  it('retrievalMemoryIds (chat retrieval)', async () => {
    const chatHome = await memory(homeOrg, 'chat-home8847');
    // The home memory comes first; the marked ones follow in link order, and the two links may share a createdAt (BLIND B2).
    const searched = async () => { const [first, ...rest] = await retrievalMemoryIds(db, chatHome, agentId); return [first, rest.sort()]; };
    expect(await searched()).toEqual([chatHome, [home, foreign].sort()]);
    await deleteForeignOrg();
    expect(await searched()).toEqual([chatHome, [home]]);
  });

  it('sharedChatKnowledgeMemoryIds (chat scope)', async () => {
    expect((await sharedChatKnowledgeMemoryIds(db, agentId, appId, caller)).sort()).toEqual([home, foreign].sort());
    await deleteForeignOrg();
    expect(await sharedChatKnowledgeMemoryIds(db, agentId, appId, caller)).toEqual([home]);
  });

  it('sharedChatKnowledgeMemoryIds still leaves out a per-user memory linked to the Agent (the rewritten filter, Anita F2)', async () => {
    // A legacy user holding: class 'knowledge' with no owner, but marked as one user's memory of this Agent.
    const perUser = (await db.memory.create({
      data: { id: generateId(), organizationId: homeOrg, urn: 'per-user8847.example:m', name: 'per-user8847', class: 'knowledge', visibility: 'PUBLIC', userMemoryOfAgentId: agentId },
    })).id;
    await db.agentMemoryItem.create({ data: { agentId, memoryId: perUser, role: 'read' } });
    expect((await sharedChatKnowledgeMemoryIds(db, agentId, appId, caller)).sort()).toEqual([home, foreign].sort());
  });

  it('sharedChatKnowledgeMemoryIds still leaves out a linked memory that is not knowledge (the rewritten filter, QA C1)', async () => {
    // This App's own app-class memory: it passes every later step of the function, so only the class keeps it out.
    const appMemory = (await db.memory.create({
      data: { id: generateId(), organizationId: homeOrg, appId, urn: 'app8847.example:m', name: 'app8847', class: 'app' },
    })).id;
    await db.agentMemoryItem.create({ data: { agentId, memoryId: appMemory, role: 'read' } });
    expect((await sharedChatKnowledgeMemoryIds(db, agentId, appId, caller)).sort()).toEqual([home, foreign].sort());
  });
});
