import { expect, vi } from 'vitest';
import * as orgDefaults from '../api/graphql/schema/resolvers.memoryConfigOrgDefault.js';

type StageArgs = Parameters<typeof orgDefaults.applyOrgDefaultsAtCreation>;

/** What the failing org-default stage saw when it ran. */
export interface OrgDefaultStageCall {
  args: StageArgs[1];
  /** The new memory's name, read through the stage's own transaction client; null when that client cannot see it. */
  memoryNameInStageTx: string | null;
}

/**
 * Fault injection at the org-default stage of `createMemory` (#8857 item 2): the last step of its transaction, the one
 * site that runs after the Memory row is written (`resolvers.mutation.memory.ts`, `applyOrgDefaultsAtCreation`).
 *
 * The spy throws on EVERY call, so a second call fails loudly instead of falling through to the real stage and its
 * `FOR SHARE` lock. Each call records its arguments and whether the new Memory row is visible through the transaction
 * client the stage was handed. `expectStage` asserts them after the expected rejection, so a failure injected at the
 * wrong stage (outside the transaction, before the row, for another org or actor) fails with a diagnostic that names
 * the stage, instead of passing on "it rejected and nothing was left".
 *
 * Call `restore()` before a retry that must reach the real stage.
 */
export function failOrgDefaultStage(message: string) {
  const calls: OrgDefaultStageCall[] = [];
  const spy = vi.spyOn(orgDefaults, 'applyOrgDefaultsAtCreation').mockImplementation(async (tx, args) => {
    const row = await tx.memory.findUnique({ where: { id: args.memoryId }, select: { name: true } });
    calls.push({ args, memoryNameInStageTx: row?.name ?? null });
    throw new Error(message);
  });
  return {
    calls,
    restore: () => spy.mockRestore(),
    /** Exactly one call, for this org and actor, with the named memory already written in the stage's transaction. */
    expectStage(expected: { orgId: string; actor: string; memoryName: string }) {
      expect(calls, 'org-default stage: number of calls').toHaveLength(1);
      expect(calls[0], 'org-default stage: arguments and the row its transaction sees').toEqual({
        args: { memoryId: expect.any(String), orgId: expected.orgId, actor: expected.actor },
        memoryNameInStageTx: expected.memoryName,
      });
    },
  };
}
