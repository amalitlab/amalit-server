import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { callers, code, gctx, memories, seedWorld, users } from './accessGateWorld6153.js';
import { requireMemoryManageAccess } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { memoryMutations } from '../../modules/core/api/graphql/schema/resolvers.mutation.memory.js';
import { gitMirrorMutations } from '../../tools/gh/api/graphql/schema/resolvers.mutation.gitMirror.js';
import { canManageMemoryConfig, memoryConfigMutations, memoryConfigQueries } from '../../modules/core/api/graphql/schema/resolvers.memoryConfig.js';
import { managesGrantMemory, MANAGED_MEMORY_SELECT } from '../../modules/platform/lib/grants/memoryManager.js';
import { canManageAssetPublicLink, PUBLIC_LINK_MEMORY_SELECT } from '../../modules/core/lib/asset/publicLink.js';
import { canWriteToMemory, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import { questionMutations } from '../../modules/platform/api/graphql/schema/resolvers.questions.js';

// hadron-internal#131 (cor:agt:010:01, #1719 R5a): a run never reaches a private memory, so the manage gate refuses it there.
// The callers of requireMemoryManageAccess that a run could be handed (the memory settings and token doors, the Git mirror doors, the
// question-log door, the memory configuration doors, the grant-manager predicate, the remote-images setter in its own test), driven as
// a run of the owner's App against the owner's private memory. Before the refusal each of these passed the gate or answered true; after
// it each refuses (as not found where the door conceals), and nothing is written. The public-link door, the MCP sync tool's first gate
// and the team worklog door never reach the gate for a private memory, and the subscription door is refused by its own lookup: all
// four are asserted unchanged.
const PRIVATE = ['pv:free:o1', 'pv:in-app1'] as const;
const runAuth = () => callers['run:app1:o1-contrib']!;
const run = () => gctx(runAuth());
const outcome = async (f: () => Promise<unknown>) => { try { await f(); return 'OK'; } catch (e) { return code(e); } };
const rowOf = (id: string) => db.memory.findUniqueOrThrow({ where: { id } });

beforeAll(async () => { await seedWorld(); }, 120_000);
afterAll(async () => { await cleanDb(db); });

describe('hadron-internal#131: a run is not a manager of a private memory', () => {
  for (const pv of PRIVATE) {
    const id = () => memories[pv]!.id;

    it(`${pv}: the gate refuses a run, and every caller of it refuses and writes nothing`, async () => {
      const before = await rowOf(id());
      expect(await outcome(async () => requireMemoryManageAccess(run(), await rowOf(id()) as any))).toBe('FORBIDDEN');
      expect(await outcome(async () => requireMemoryManageAccess(run(), await rowOf(id()) as any, 'READER'))).toBe('FORBIDDEN');
      const m = memoryMutations as any;
      const res = {
        updateMemory: await outcome(() => m.updateMemory(null, { ref: id(), name: 'x131' }, run())),
        retryFailedEmbeddings: await outcome(() => m.retryFailedEmbeddings(null, { memoryRef: id() }, run())),
        setMemorySourceToken: await outcome(() => m.setMemorySourceToken(null, { ref: id(), token: 'tok131' }, run())),
        syncMemory: await outcome(() => (gitMirrorMutations as any).syncMemory(null, { ref: id() }, run())),
        pushMemoryToGit: await outcome(() => (gitMirrorMutations as any).pushMemoryToGit(null, { ref: id() }, run())),
        createQuestionLog: await outcome(() => (questionMutations as any).createQuestionLog(null, { memoryRef: id(), loc: 'q131', defaultDeciders: [runAuth().userId] }, run())),
        updateMemorySubscription: await outcome(() => m.updateMemorySubscription(null, { memoryRef: id(), orgRef: memories['k:o1']?.id ?? id(), role: 'READER' }, run())),
        memoryConfig: await outcome(() => (memoryConfigQueries as any).memoryConfig(null, { memoryRef: id() }, run())),
        createNodeRoleRule: await outcome(() => (memoryConfigMutations as any).createNodeRoleRule(null, { memoryRef: id(), input: { role: 'task' } }, run())),
      };
      expect(res).toEqual({
        updateMemory: 'MEMORY_NOT_FOUND', retryFailedEmbeddings: 'MEMORY_NOT_FOUND', setMemorySourceToken: 'MEMORY_NOT_FOUND',
        updateMemorySubscription: 'NOT_FOUND', syncMemory: 'MEMORY_NOT_FOUND', pushMemoryToGit: 'MEMORY_NOT_FOUND', createQuestionLog: 'MEMORY_NOT_FOUND',
        memoryConfig: 'MEMORY_NOT_FOUND', createNodeRoleRule: 'MEMORY_NOT_FOUND',
      });
      const after = await rowOf(id());
      expect(after.sourceTokenEncrypted).toBe(before.sourceTokenEncrypted);
      expect(after.name).toBe(before.name);
      expect(after.updatedAt).toEqual(before.updatedAt);
      expect(await db.memoryConfig.count({ where: { memoryId: id() } })).toBe(0);
      expect(await db.node.count({ where: { memoryId: id(), loc: { startsWith: 'q131' } } })).toBe(0);
      expect(await db.nodeRoleRule.count({ where: { config: { memoryId: id() } } })).toBe(0);
    }, 120_000);

    it(`${pv}: a run does not delete it`, async () => {
      // The delete door authorizes through requireMemoryDeleteAccess, not the manage gate.
      expect(await outcome(() => (memoryMutations as any).deleteMemory(null, { ref: id() }, run()))).not.toBe('OK');
      expect((await rowOf(id())).deletedAt).toBeNull();
    });

    it(`${pv}: a run is not a manager in the boolean doors either`, async () => {
      const memory = await db.memory.findUniqueOrThrow({ where: { id: id() }, select: MANAGED_MEMORY_SELECT });
      expect(await managesGrantMemory(run(), memory as any)).toBe(false);
      expect(await canManageMemoryConfig(run(), await rowOf(id()) as any)).toBe(false);
      const link = await db.memory.findUniqueOrThrow({ where: { id: id() }, select: PUBLIC_LINK_MEMORY_SELECT });
      expect(await canManageAssetPublicLink(run() as any, link as any)).toBe(false);
      expect(await canWriteToMemory(db, runAuth(), id(), EXPLICIT_REF)).toBe(false);
    });

    it(`${pv}: the owner signed in as themselves keeps manage`, async () => {
      const owner = gctx(callers['o1-contrib']!);
      const memory = await db.memory.findUniqueOrThrow({ where: { id: id() }, select: MANAGED_MEMORY_SELECT });
      expect(await outcome(async () => requireMemoryManageAccess(owner, await rowOf(id()) as any))).toBe('OK');
      expect(await managesGrantMemory(owner, memory as any)).toBe(true);
      expect(await canManageMemoryConfig(owner, await rowOf(id()) as any)).toBe(true);
    });

    it(`${pv}: an App key and an impersonated session are refused, as before`, async () => {
      for (const name of ['key:app1', 'imp:padmin>o1-reader']) {
        expect(await outcome(async () => requireMemoryManageAccess(gctx(callers[name]!), await rowOf(id()) as any)), name).toBe('FORBIDDEN');
      }
      // An impersonation of the owner themselves: the ownership comparison alone would admit it.
      const asOwner = gctx(callers['o1-contrib']!, { impersonation: { actorUserId: users['padmin'] } } as any);
      expect(await outcome(async () => requireMemoryManageAccess(asOwner, await rowOf(id()) as any))).toBe('FORBIDDEN');
    });
  }

  it('a run on a personal memory of its user keeps manage within its App (cor:acl:040:02)', async () => {
    const personal = await rowOf(memories['p:in-app1']!.id);
    expect(personal.class).toBe('personal');
    expect(await outcome(async () => requireMemoryManageAccess(run(), personal as any))).toBe('OK');
    expect(await managesGrantMemory(run(), await db.memory.findUniqueOrThrow({ where: { id: personal.id }, select: MANAGED_MEMORY_SELECT }) as any)).toBe(true);
  });
});
