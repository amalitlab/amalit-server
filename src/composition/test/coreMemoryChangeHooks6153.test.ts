/**
 * #6153: `core`'s five slots of what a module above writes inside its memory doors (`src/modules/core/needs.ts`, "What a
 * module above writes inside `core`'s memory doors"), with the fillers a server has (`src/composition/hooks.ts`), with
 * none, and with the fillers of a memory-only composition (`src/composition/memoryOnlyMemoryChanges.ts`).
 *
 * What the doors did before the cut is held by `memoryChangePins6153.test.ts` (recordings and rollback pins). This file
 * holds the slots' contracts, through the real resolvers: who fills them; that each is required (a composition that
 * fills nothing does not start, and the door refuses); that a memory-only composition fills them on purpose and then
 * every door admits and leaves the module's rows alone; and, with a recorder in place of a filler, the client and the
 * facts each door hands over and the moment it asks: which of `core`'s locks are held, which of `core`'s writes have
 * happened and which have not.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { parseDataKey } from '../../shared/lib/crypto.js';
import { withTestOperationKey } from '../../shared/test/operationKey.js';
import { assertRequiredNeedsFilled, NeedsSlotTakenError, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, type CoreNeeds } from '../../modules/core/needs.js';
import { isAuthenticatedDataEnvelope } from '../../modules/core/lib/nodeCrypto.js';
import { chatEncryptionHeldBack, chatOfNodeEncrypted, chatsEncryptedOnPromotion } from '../../modules/platform/lib/chatEncryption.js';
import { agentLinksBeforeVisibilityChange, agentLinksOnVisibilityChanged } from '../../modules/platform/lib/agentPublicCongruence.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideCoreNeeds } from '../hooks.js';
import {
  memoryOnlyBeforeVisibilityChange, memoryOnlyEncryptedOnPromotion, memoryOnlyEncryptionHeldBack, memoryOnlyNodeEncrypted, memoryOnlyRowsEncrypted,
  memoryOnlyVisibilityChanged,
} from '../memoryOnlyMemoryChanges.js';
import { MEMORY_CHANGE_SLOTS } from './memoryChangeFillers.js';
import { sealChatbotValuesOfMemory } from '../../modules/platform/lib/chatbotValues/store.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const fid = (n: number): string => `6153d${String(n).padStart(27, '0')}`;
const ORG = fid(1), OTHER_ORG = fid(2), OWNER = fid(3), APP_USER = fid(4), AGENT = fid(5), APP = fid(6), MEMORY = fid(10);
const ROOT = fid(11), PLAIN = fid(12), BLOCKED = fid(13), TURN = fid(20), FOREIGN_AGENT = fid(30), OWN_PUBLIC = fid(31), FOREIGN_LINK = fid(32), OWN_LINK = fid(33);
const DATA_KEY = Buffer.alloc(32, 7).toString('base64');
const KEY = parseDataKey(DATA_KEY);
const PLAIN_STATE = { conversationName: 'intake', stageName: 'first' };
const PLAIN_ANSWER = { displayMessage: 'SYNTHETIC-PLAIN-ANSWER' };
const TAMPERED = { __enc: 'tampered-envelope' };

const PLATFORM: { [K in (typeof MEMORY_CHANGE_SLOTS)[number]]: CoreNeeds[K] } = {
  memoryEncryptedOnPromotion: chatsEncryptedOnPromotion,
  memoryNodeEncrypted: chatOfNodeEncrypted,
  memoryRowsEncrypted: sealChatbotValuesOfMemory,
  memoryEncryptionHeldBack: chatEncryptionHeldBack,
  beforeMemoryVisibilityChange: agentLinksBeforeVisibilityChange,
  memoryVisibilityChanged: agentLinksOnVisibilityChanged,
};
const MEMORY_ONLY: typeof PLATFORM = {
  memoryEncryptedOnPromotion: memoryOnlyEncryptedOnPromotion,
  memoryNodeEncrypted: memoryOnlyNodeEncrypted,
  memoryRowsEncrypted: memoryOnlyRowsEncrypted,
  memoryEncryptionHeldBack: memoryOnlyEncryptionHeldBack,
  beforeMemoryVisibilityChange: memoryOnlyBeforeVisibilityChange,
  memoryVisibilityChanged: memoryOnlyVisibilityChanged,
};

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

/** Empty `core`'s register, put back every other slot as the composition filled it, and fill these five with `fill` (none left out of it are filled). */
function fillMemoryChanges(fill: Partial<typeof PLATFORM>): void {
  const others = {
    removal: coreNeeds.use('beforeMemoryRemoved'), reconfigured: coreNeeds.use('beforeMemoryReconfigured'),
    families: coreNeeds.use('ownedNodeFamilies'), rules: coreNeeds.use('memoryAccessRules'),
    acts: coreNeeds.use('appRowActs'), actsProvider: coreNeeds.providers().appRowActs[0]!,
    gitFields: coreNeeds.use('memoryGitFields'), gitFieldsProvider: coreNeeds.providers().memoryGitFields[0]!,
    agentListsTask: coreNeeds.use('agentListsTask'), softDeleted: coreNeeds.use('afterMemorySoftDeleted'),
    channels: coreNeeds.use('channelsOfMemory'),
    clientErrors: coreNeeds.use('clientErrorMappings'), clientErrorsProvider: coreNeeds.providers().clientErrorMappings[0]!,
    toolRefusal: coreNeeds.use('toolRefusal'), toolRefusalProvider: coreNeeds.providers().toolRefusal[0]!,
  };
  restore = coreNeeds.clearForTests();
  coreNeeds.provide('beforeMemoryRemoved', 'platform', others.removal);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', others.reconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', others.families);
  coreNeeds.provide('memoryAccessRules', 'platform', others.rules);
  coreNeeds.provide('appRowActs', others.actsProvider, others.acts);
  coreNeeds.provide('memoryGitFields', others.gitFieldsProvider, others.gitFields);
  coreNeeds.provide('agentListsTask', 'platform', others.agentListsTask);
  coreNeeds.provide('afterMemorySoftDeleted', 'platform', others.softDeleted);
  coreNeeds.provide('channelsOfMemory', 'platform', others.channels);
  coreNeeds.provide('clientErrorMappings', others.clientErrorsProvider, others.clientErrors);
  coreNeeds.provide('toolRefusal', others.toolRefusalProvider, others.toolRefusal);
  for (const [slot, fn] of Object.entries(fill)) coreNeeds.provide(slot as never, 'filler', fn as never);
}

// ── The worlds (as in memoryChangePins6153.test.ts) ─────────────────────────────────────────────────────────────

beforeEach(async () => {
  await cleanDb(db);
  await db.organization.create({ data: { id: ORG, name: 'hooks6153', urn: 'hooks6153.example' } });
  await db.organization.create({ data: { id: OTHER_ORG, name: 'other6153h', urn: 'other6153h.example' } });
  await db.user.create({ data: { id: OWNER, handle: 'owner6153hooks', roles: [] } });
  await db.orgMember.create({ data: { organizationId: ORG, userId: OWNER, role: 'ADMIN' } });
  await db.agent.create({ data: { id: AGENT, organizationId: ORG, name: 'hooks agent', urn: 'hooks6153.example:agent' } });
});

async function chatRoot(userId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await db.node.create({ data: { id: ROOT, memoryId: MEMORY, loc: 'chats:root', name: 'root', nodeType: 'record', content: 'ROOT-CONTENT', data: {}, ...extra } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: ROOT, state: PLAIN_STATE } });
  await db.chatTurn.create({ data: { id: TURN, chatRootNodeId: ROOT, userId, kind: 'TURN', clientKey: 'k', state: 'APPLIED', result: PLAIN_ANSWER } });
  await db.node.create({ data: { id: PLAIN, memoryId: MEMORY, loc: 'notes', name: 'notes', content: 'PLAIN-CONTENT' } });
}
async function blockedRoot(): Promise<void> {
  await db.node.create({ data: { id: BLOCKED, memoryId: MEMORY, loc: 'chats:bad', name: 'bad', nodeType: 'record', content: 'BAD', data: {} } });
  await db.chatRootEngineState.create({ data: { chatRootNodeId: BLOCKED, state: TAMPERED } });
}
async function privateMemory(opts: { blocked?: boolean } = {}): Promise<void> {
  await db.memory.create({ data: { id: MEMORY, organizationId: ORG, urn: 'hooks6153.example:enc', name: 'enc', class: 'private', userId: OWNER, createdBy: OWNER, userMemoryOfAgentId: AGENT } });
  await chatRoot(OWNER, { createdBy: OWNER });
  if (opts.blocked) await blockedRoot();
}
const ownerCtx = (): Context => ({ workerCredential: null, db, userId: OWNER, roles: [], portalHumanUserId: OWNER } as Context);
const encrypt = () => encryptWithSecret(null, { memoryRef: MEMORY, dataKey: DATA_KEY }, ownerCtx());

async function anonymousMemory(opts: { blocked?: boolean } = {}): Promise<void> {
  await db.app.create({ data: { id: APP, name: 'hooks app', urn: 'hooks6153.example:app', organizationId: ORG, identifyUserMethod: 'SECRET', createUserPermission: 'IMPLICIT' } });
  await db.appAgent.create({ data: { appId: APP, agentId: AGENT } });
  await db.user.create({ data: { id: APP_USER, handle: 'appuser6153hooks', externalAppId: APP, externalId: 'hooks-6153', identityProvider: 'APP', createdBy: APP } });
  await db.memory.create({ data: { id: MEMORY, organizationId: ORG, appId: APP, userMemoryOfAgentId: AGENT, userId: null, createdBy: null, class: 'app', anonymousExpiresAt: new Date(Date.now() + 86_400_000), urn: 'hooks6153.example:anon', name: 'anon' } });
  await chatRoot(APP_USER);
  if (opts.blocked) await blockedRoot();
}
const promote = () => withTestOperationKey(DATA_KEY, APP, () => M.linkMemoryToUser(null, { memoryRef: MEMORY, externalUserId: 'hooks-6153' }, { workerCredential: null, db, appId: APP, roles: [] } as Context));

async function publicKnowledge(opts: { ownPublicAgent?: boolean } = {}): Promise<void> {
  await db.memory.create({ data: { id: MEMORY, organizationId: ORG, urn: 'hooks6153.example:pub', name: 'pub', class: 'knowledge', visibility: 'PUBLIC' } });
  await db.agent.create({ data: { id: FOREIGN_AGENT, organizationId: OTHER_ORG, name: 'foreign', urn: 'other6153h.example:foreign', visibility: 'PUBLIC' } as never });
  await db.agentMemoryItem.create({ data: { id: FOREIGN_LINK, agentId: FOREIGN_AGENT, memoryId: MEMORY, role: 'read' } });
  if (opts.ownPublicAgent) {
    await db.agent.create({ data: { id: OWN_PUBLIC, organizationId: ORG, name: 'ownpublic', urn: 'hooks6153.example:ownpublic', visibility: 'PUBLIC' } as never });
    await db.agentMemoryItem.create({ data: { id: OWN_LINK, agentId: OWN_PUBLIC, memoryId: MEMORY, role: 'read' } });
  }
}
const narrow = (extra: Record<string, unknown> = {}) => M.updateMemory(null, { ref: MEMORY, visibility: 'ORGANIZATION', ...extra }, ownerCtx());

const stateOf = async (id: string) => (await db.chatRootEngineState.findUniqueOrThrow({ where: { chatRootNodeId: id } })).state;
const answer = async () => (await db.chatTurn.findUniqueOrThrow({ where: { id: TURN } })).result;
const memoryRow = () => db.memory.findUniqueOrThrow({ where: { id: MEMORY } });
/** Whether another connection is kept from taking `lock` on the row now: the asking transaction holds a conflicting lock. */
async function lockedElsewhere(sql: Prisma.Sql): Promise<boolean> {
  try { await db.$transaction((tx) => tx.$queryRaw(sql)); return false; } catch (e) { return /55P03|could not obtain lock/.test(String((e as Error).message) + JSON.stringify(e)); }
}
const isTx = (client: unknown) => !('$transaction' in (client as object));

// ── Who fills them ──────────────────────────────────────────────────────────────────────────────────────────────

describe('who fills them', () => {
  it("the composition names platform's functions, and fills them again after the register was emptied", () => {
    for (const slot of MEMORY_CHANGE_SLOTS) expect(coreNeeds.providers()[slot], slot).toEqual(['platform']);
    restore = coreNeeds.clearForTests();
    for (const slot of MEMORY_CHANGE_SLOTS) expect(coreNeeds.providers()[slot], slot).toEqual([]);
    provideCoreNeeds();
    for (const slot of MEMORY_CHANGE_SLOTS) {
      expect(coreNeeds.providers()[slot], slot).toEqual(['platform']);
      expect(coreNeeds.use(slot), slot).toBe(PLATFORM[slot]);
      expect(coreNeeds.use(slot), slot).not.toBe(MEMORY_ONLY[slot]);
    }
  });

  it('each is one module: a second module that provides is refused', () => {
    for (const slot of MEMORY_CHANGE_SLOTS) {
      expect(() => coreNeeds.provide(slot, 'another', MEMORY_ONLY[slot] as never), slot).toThrow(NeedsSlotTakenError);
    }
  });
});

// ── Required ────────────────────────────────────────────────────────────────────────────────────────────────────

describe('with nothing filling them', () => {
  it('the server does not start: the start check names all five', () => {
    fillMemoryChanges({});
    expect(unfilledRequiredNeeds()).toEqual(MEMORY_CHANGE_SLOTS.map((s) => `core.${s}`));
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('encryptMemory refuses at the first node it converts; the chat row is left as it was', async () => {
    await privateMemory();
    fillMemoryChanges({ memoryEncryptedOnPromotion: PLATFORM.memoryEncryptedOnPromotion, memoryEncryptionHeldBack: PLATFORM.memoryEncryptionHeldBack, beforeMemoryVisibilityChange: PLATFORM.beforeMemoryVisibilityChange, memoryVisibilityChanged: PLATFORM.memoryVisibilityChanged });
    await expect(encrypt()).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect(await stateOf(ROOT)).toEqual(PLAIN_STATE);
  });

  it('the promotion refuses and commits nothing', async () => {
    await anonymousMemory();
    fillMemoryChanges({ memoryNodeEncrypted: PLATFORM.memoryNodeEncrypted, memoryEncryptionHeldBack: PLATFORM.memoryEncryptionHeldBack, beforeMemoryVisibilityChange: PLATFORM.beforeMemoryVisibilityChange, memoryVisibilityChanged: PLATFORM.memoryVisibilityChanged });
    await expect(promote()).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect((await memoryRow()).isEncrypted).toBe(false);
    expect(await answer()).toEqual(PLAIN_ANSWER);
  });

  it('a held-back row with no refusal filler is refused, not admitted', async () => {
    await privateMemory({ blocked: true });
    fillMemoryChanges({ memoryEncryptedOnPromotion: PLATFORM.memoryEncryptedOnPromotion, memoryNodeEncrypted: PLATFORM.memoryNodeEncrypted, beforeMemoryVisibilityChange: PLATFORM.beforeMemoryVisibilityChange, memoryVisibilityChanged: PLATFORM.memoryVisibilityChanged });
    await expect(encrypt()).rejects.toBeInstanceOf(NeedsUnfilledError);
  });

  it('updateMemory refuses a visibility change before its transaction, and one inside it; nothing is written', async () => {
    await publicKnowledge();
    fillMemoryChanges({ ...PLATFORM, beforeMemoryVisibilityChange: undefined } as never);
    await expect(narrow()).rejects.toBeInstanceOf(NeedsUnfilledError);
    restore?.(); restore = null;
    fillMemoryChanges({ ...PLATFORM, memoryVisibilityChanged: undefined } as never);
    await expect(narrow()).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect((await memoryRow()).visibility).toBe('PUBLIC');
    expect((await db.agentMemoryItem.findUniqueOrThrow({ where: { id: FOREIGN_LINK } })).deletedAt).toBeNull();
  });
});

// ── A memory-only composition ───────────────────────────────────────────────────────────────────────────────────

describe('a composition with no module above core', () => {
  it('fills all five on purpose; then the server starts', () => {
    fillMemoryChanges(MEMORY_ONLY);
    expect(unfilledRequiredNeeds()).toEqual([]);
  });

  it('its fillers do nothing and answer nothing', async () => {
    expect([...(await memoryOnlyEncryptedOnPromotion({} as never, { memoryId: 'm', key: KEY }))]).toEqual([]);
    expect(await memoryOnlyNodeEncrypted({} as never, { memoryId: 'm', nodeId: 'n', key: KEY })).toEqual({ heldBack: false, converted: false });
    expect(memoryOnlyEncryptionHeldBack({ memoryId: 'm', door: 'encryption', heldBackNodeIds: new Set(['n']), scanFinished: true, progressCommitted: false })).toBeUndefined();
  });

  it('encryptMemory encrypts the nodes and leaves rows it does not know as they are', async () => {
    await privateMemory({ blocked: true });
    fillMemoryChanges(MEMORY_ONLY);
    const done = await encrypt();
    expect(done.isEncrypted).toBe(true);
    expect(await stateOf(ROOT)).toEqual(PLAIN_STATE);
    expect(await answer()).toEqual(PLAIN_ANSWER);
    expect((await db.node.findUniqueOrThrow({ where: { id: ROOT } })).content).toMatch(/^enc:v1:/);
  });

  it('the promotion admits, and leaves rows it does not know as they are', async () => {
    await anonymousMemory({ blocked: true });
    fillMemoryChanges(MEMORY_ONLY);
    await promote();
    expect((await memoryRow()).isEncrypted).toBe(true);
    expect(await stateOf(ROOT)).toEqual(PLAIN_STATE);
  });

  it('updateMemory narrows a memory whatever Agents refer to it, and revokes nothing', async () => {
    await publicKnowledge({ ownPublicAgent: true });
    fillMemoryChanges(MEMORY_ONLY);
    await narrow();
    expect((await memoryRow()).visibility).toBe('ORGANIZATION');
    expect((await db.agentMemoryItem.findUniqueOrThrow({ where: { id: FOREIGN_LINK } })).deletedAt).toBeNull();
  });
});

// ── What each door hands over, and when ─────────────────────────────────────────────────────────────────────────

describe('the moment each door asks, and what it hands over', () => {
  it('encryptMemory: each node in its own transaction, under the memory and the node lock, before the node is encrypted', async () => {
    await privateMemory();
    const seen: unknown[] = [];
    fillMemoryChanges({
      ...PLATFORM,
      memoryNodeEncrypted: async (tx, node) => {
        const row = await tx.node.findUniqueOrThrow({ where: { id: node.nodeId } });
        seen.push({
          node: node.nodeId, memory: node.memoryId, key: node.key.raw.equals(KEY.raw), tx: isTx(tx), content: row.content,
          memoryLocked: await lockedElsewhere(Prisma.sql`SELECT id FROM memories WHERE id = ${MEMORY} FOR UPDATE NOWAIT`),
          nodeLocked: await lockedElsewhere(Prisma.sql`SELECT id FROM nodes WHERE id = ${node.nodeId} FOR SHARE NOWAIT`),
          flipped: (await tx.memory.findUniqueOrThrow({ where: { id: MEMORY } })).isEncrypted,
        });
        return { heldBack: false, converted: false };
      },
    });
    await encrypt();
    // Two passes: the first converts both nodes' fields, the second finds them sealed (the filler is asked again).
    expect(seen).toHaveLength(4);
    expect((seen.slice(2) as Array<{ content: string }>).map((x) => /^enc:v1:/.test(x.content))).toEqual([true, true]);
    expect(seen.slice(0, 2)).toEqual([
      { node: ROOT, memory: MEMORY, key: true, tx: true, content: 'ROOT-CONTENT', memoryLocked: true, nodeLocked: true, flipped: true },
      { node: PLAIN, memory: MEMORY, key: true, tx: true, content: 'PLAIN-CONTENT', memoryLocked: true, nodeLocked: true, flipped: true },
    ]);
  });

  it('encryptMemory: what the node answers decides the refusal and its facts, asked once after the passes', async () => {
    await privateMemory();
    const reports: unknown[] = [];
    let calls = 0;
    fillMemoryChanges({
      ...PLATFORM,
      memoryNodeEncrypted: async (_tx, node) => { calls += 1; return { heldBack: node.nodeId === ROOT, converted: false }; },
      memoryEncryptionHeldBack: (report) => { reports.push({ ...report, heldBackNodeIds: [...report.heldBackNodeIds] }); throw new Error('REFUSED BY THE FILLER'); },
    });
    await expect(encrypt()).rejects.toThrow('REFUSED BY THE FILLER');
    // The first pass converts the two nodes' fields; the second finds nothing to convert and ends the scan.
    expect(calls).toBe(4);
    expect(reports).toEqual([{ memoryId: MEMORY, door: 'encryption', heldBackNodeIds: [ROOT], scanFinished: true, progressCommitted: true }]);
    // A filler that returns does not let the door finish: `core` throws its own error.
    restore?.(); restore = null;
    fillMemoryChanges({ ...PLATFORM, memoryNodeEncrypted: async (_tx, node) => ({ heldBack: node.nodeId === ROOT, converted: false }), memoryEncryptionHeldBack: () => {} });
    await expect(encrypt()).rejects.toThrow(/left 1 node\(s\) with rows held back, and no refusal was thrown/);
  });

  it('encryptMemory: a node answer of converted keeps the pass going (it counts as progress)', async () => {
    await privateMemory();
    await encrypt();
    let calls = 0;
    fillMemoryChanges({ ...PLATFORM, memoryNodeEncrypted: async () => { calls += 1; return { heldBack: false, converted: calls <= 2 }; } });
    await encrypt();
    // Pass 1 converts (the filler says so), pass 2 does not: two nodes each.
    expect(calls).toBe(4);
  });

  it('the promotion: in its transaction, after the nodes are encrypted under the locks, before the flip and the URN', async () => {
    await anonymousMemory();
    const seen: unknown[] = [];
    fillMemoryChanges({
      ...PLATFORM,
      memoryEncryptedOnPromotion: async (tx, promotion) => {
        const m = await tx.memory.findUniqueOrThrow({ where: { id: promotion.memoryId } });
        seen.push({
          memory: promotion.memoryId, key: promotion.key.raw.equals(KEY.raw), tx: isTx(tx),
          nodeEncrypted: /^enc:v1:/.test((await tx.node.findUniqueOrThrow({ where: { id: PLAIN } })).content ?? ''),
          memoryLocked: await lockedElsewhere(Prisma.sql`SELECT id FROM memories WHERE id = ${MEMORY} FOR SHARE NOWAIT`),
          nodeLocked: await lockedElsewhere(Prisma.sql`SELECT id FROM nodes WHERE id = ${PLAIN} FOR SHARE NOWAIT`),
          userLocked: await lockedElsewhere(Prisma.sql`SELECT id FROM users WHERE id = ${APP_USER} FOR UPDATE NOWAIT`),
          flipped: m.isEncrypted, urn: m.urn, aliases: await tx.urnAlias.count({ where: { entityId: MEMORY } }),
        });
        return new Set<string>();
      },
    });
    await promote();
    expect(seen).toEqual([{
      memory: MEMORY, key: true, tx: true, nodeEncrypted: true, memoryLocked: true, nodeLocked: true, userLocked: true,
      flipped: false, urn: 'hooks6153.example:anon', aliases: 0,
    }]);
    expect((await memoryRow()).isEncrypted).toBe(true);
  });

  it('the promotion: a held-back node is refused through the refusal slot, with the promotion\'s facts, and nothing commits', async () => {
    await anonymousMemory();
    const reports: unknown[] = [];
    fillMemoryChanges({
      ...PLATFORM,
      memoryEncryptedOnPromotion: async () => new Set([ROOT]),
      memoryEncryptionHeldBack: (report) => { reports.push({ ...report, heldBackNodeIds: [...report.heldBackNodeIds] }); throw new Error('REFUSED BY THE FILLER'); },
    });
    await expect(promote()).rejects.toThrow('REFUSED BY THE FILLER');
    expect(reports).toEqual([{ memoryId: MEMORY, door: 'promotion', heldBackNodeIds: [ROOT], scanFinished: true, progressCommitted: false }]);
    expect((await memoryRow()).isEncrypted).toBe(false);
  });

  it('updateMemory: first on the request\'s client with the row as it was, then in the transaction with the row as written and the actor', async () => {
    await publicKnowledge();
    const seen: unknown[] = [];
    fillMemoryChanges({
      ...PLATFORM,
      beforeMemoryVisibilityChange: async (client, change) => {
        seen.push({ at: 'before', tx: isTx(client), visibility: change.memory.visibility, next: change.nextVisibility, id: change.memory.id });
      },
      memoryVisibilityChanged: async (tx, change) => {
        seen.push({
          at: 'changed', tx: isTx(tx), visibility: change.memory.visibility, next: change.nextVisibility, id: change.memory.id, actor: change.actor,
          stored: (await tx.memory.findUniqueOrThrow({ where: { id: MEMORY } })).visibility,
          locked: await lockedElsewhere(Prisma.sql`SELECT id FROM memories WHERE id = ${MEMORY} FOR SHARE NOWAIT`),
        });
      },
    });
    await narrow();
    expect(seen).toEqual([
      { at: 'before', tx: false, visibility: 'PUBLIC', next: 'ORGANIZATION', id: MEMORY },
      { at: 'changed', tx: true, visibility: 'ORGANIZATION', next: 'ORGANIZATION', id: MEMORY, actor: OWNER, stored: 'ORGANIZATION', locked: true },
    ]);
    // The filler did not revoke, so the link is live: core writes no link of its own.
    expect((await db.agentMemoryItem.findUniqueOrThrow({ where: { id: FOREIGN_LINK } })).deletedAt).toBeNull();
  });

  it('updateMemory: a refusal of either filler reaches the caller unchanged, and the one inside rolls the update back', async () => {
    await publicKnowledge();
    const refusal = new Error('REFUSED BY THE FILLER');
    fillMemoryChanges({ ...PLATFORM, beforeMemoryVisibilityChange: async () => { throw refusal; } });
    await expect(narrow()).rejects.toBe(refusal);
    restore?.(); restore = null;
    fillMemoryChanges({ ...PLATFORM, memoryVisibilityChanged: async () => { throw refusal; } });
    await expect(narrow({ name: 'renamed' })).rejects.toBe(refusal);
    expect([(await memoryRow()).visibility, (await memoryRow()).name]).toEqual(['PUBLIC', 'pub']);
  });

  it('updateMemory with no visibility asks neither', async () => {
    await publicKnowledge();
    const asked: string[] = [];
    fillMemoryChanges({ ...PLATFORM, beforeMemoryVisibilityChange: async () => { asked.push('before'); }, memoryVisibilityChanged: async () => { asked.push('changed'); } });
    await M.updateMemory(null, { ref: MEMORY, name: 'renamed' }, ownerCtx());
    expect(asked).toEqual([]);
  });
});
