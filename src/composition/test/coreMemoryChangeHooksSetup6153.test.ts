/**
 * #6153: the test setup fills `core`'s five slots of what a module above writes inside its memory doors
 * (`src/composition/test/registerHooks.ts`) with `platform`'s fillers, under the composition's names.
 *
 * This file loads nothing of the composition, so what it reads is what the setup provided: a test file that never
 * imports the server's resolver map still converts a memory's chats when it encrypts the memory, and still refuses a
 * narrowing a PUBLIC Agent forbids. Each slot is asked here with a client that answers as the database would, and
 * must answer what `platform`'s own function answers.
 */
import { describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { coreNeeds } from '../../modules/core/needs.js';
import { buildEngineStateIncompleteError } from '../../modules/platform/lib/chatRootEngineState.js';
import { parseDataKey } from '../../shared/lib/crypto.js';
import { MEMORY_CHANGE_SLOTS } from './memoryChangeFillers.js';

const key = parseDataKey(Buffer.alloc(32, 9).toString('base64'));
const TAMPERED = { __enc: 'tampered-envelope' };

/** A transaction client with only what the chat fillers read, recording the writes they send. */
function chatTx(opts: { state?: unknown; roots?: string[]; answers?: Array<{ id: string; result: unknown }> }) {
  const writes: string[] = [];
  const tx = {
    chatRootEngineState: {
      findMany: async () => (opts.roots ?? []).map((chatRootNodeId) => ({ chatRootNodeId })),
      findUnique: async ({ where }: { where: { chatRootNodeId: string } }) => (opts.state === undefined ? null : { chatRootNodeId: where.chatRootNodeId, state: opts.state }),
      update: async ({ where }: { where: { chatRootNodeId: string } }) => { writes.push(`state ${where.chatRootNodeId}`); return {}; },
    },
    // #8890: a chat's Worker member carries its state too; these fixtures' chats have no Channel, so no member.
    channelMember: { findMany: async () => [] },
    chatTurn: {
      findMany: async (args: { distinct?: unknown }) => (args.distinct ? (opts.roots ?? []).map((chatRootNodeId) => ({ chatRootNodeId })) : (opts.answers ?? [])),
    },
    node: { findUnique: async () => ({ memoryId: 'm1' }) },
    $queryRaw: async () => { writes.push('lock'); return []; },
    $executeRaw: async () => { writes.push('clear'); return (opts.answers ?? []).length; },
  };
  return { tx: tx as never, writes };
}

describe("the test setup fills core's slots of what a module above writes inside its memory doors", () => {
  it("each under platform's name", () => {
    for (const slot of MEMORY_CHANGE_SLOTS) expect(coreNeeds.providers()[slot], slot).toEqual(['platform']);
  });

  it("memoryNodeEncrypted: platform seals the state and clears the answers; a state that does not authenticate is held back", async () => {
    const node = coreNeeds.use('memoryNodeEncrypted');
    const plain = chatTx({ state: { stageName: 'a' }, answers: [{ id: 't1', result: { displayMessage: 'x' } }] });
    expect(await node(plain.tx, { memoryId: 'm1', nodeId: 'n1', key })).toEqual({ heldBack: false, converted: true });
    expect(plain.writes).toEqual(['state n1', 'clear']);
    const blocked = chatTx({ state: TAMPERED });
    expect(await node(blocked.tx, { memoryId: 'm1', nodeId: 'n1', key })).toEqual({ heldBack: true, converted: false });
    expect(blocked.writes).toEqual([]);
  });

  it('memoryEncryptedOnPromotion: platform locks each root, seals its state and clears the answers; answers the roots held back', async () => {
    const promotion = coreNeeds.use('memoryEncryptedOnPromotion');
    const run = chatTx({ state: TAMPERED, roots: ['n1'], answers: [{ id: 't1', result: { displayMessage: 'x' } }] });
    expect([...(await promotion(run.tx, { memoryId: 'm1', key }))]).toEqual(['n1']);
    expect(run.writes).toEqual(['lock', 'clear']);
  });

  it("memoryEncryptionHeldBack: platform's refusal, thrown, for each door", () => {
    const refuse = coreNeeds.use('memoryEncryptionHeldBack');
    for (const [door, operation] of [['promotion', 'PROMOTE_ANONYMOUS_MEMORY'], ['encryption', 'ENCRYPT_MEMORY']] as const) {
      let thrown: unknown = null;
      try { refuse({ memoryId: 'm1', door, heldBackNodeIds: new Set(['b', 'a']), scanFinished: false, progressCommitted: true }); } catch (e) { thrown = e; }
      const want = buildEngineStateIncompleteError({ memoryId: 'm1', operation, blockedRootIds: ['b', 'a'], scanFinished: false, progressCommitted: true });
      expect(thrown).toBeInstanceOf(GraphQLError);
      expect([(thrown as GraphQLError).message, (thrown as GraphQLError).extensions]).toEqual([want.message, want.extensions]);
    }
  });

  it("the two visibility slots: platform's check refuses a PUBLIC Agent of the memory's own tenant; the second one also revokes", async () => {
    const memory = { id: 'm1', class: 'knowledge', appId: null, organizationId: 'o1', ownerUserId: null, userMemoryOfAgentId: null, visibility: 'ORGANIZATION' };
    const blocking = { agent: { findFirst: async () => ({ name: 'pub' }) } } as never;
    await expect(coreNeeds.use('beforeMemoryVisibilityChange')(blocking, { memory, nextVisibility: 'ORGANIZATION' }))
      .rejects.toThrow('it is knowledge of the PUBLIC agent "pub"');
    await expect(coreNeeds.use('memoryVisibilityChanged')(blocking, { memory, nextVisibility: 'ORGANIZATION', actor: 'u1' }))
      .rejects.toThrow('it is knowledge of the PUBLIC agent "pub"');
    const revoked: unknown[] = [];
    const open = {
      agent: { findFirst: async () => null },
      agentMemoryItem: {
        findMany: async () => [{ id: 'l1', role: 'read', agentId: 'a1', agent: { organizationId: 'o2', ownerUserId: null, visibility: 'PUBLIC' } }],
        updateMany: async (args: unknown) => { revoked.push(args); return { count: 1 }; },
      },
    } as never;
    await coreNeeds.use('beforeMemoryVisibilityChange')(open, { memory, nextVisibility: 'ORGANIZATION' });
    expect(revoked).toEqual([]);
    await coreNeeds.use('memoryVisibilityChanged')(open, { memory, nextVisibility: 'ORGANIZATION', actor: 'u1' });
    expect(revoked).toMatchObject([{ where: { id: { in: ['l1'] } }, data: { deletedBy: 'u1' } }]);
  });
});
