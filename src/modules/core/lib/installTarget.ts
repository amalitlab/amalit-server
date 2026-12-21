/**
 * A write that names an App's install memory, at `core`'s node doors: the ask (#6153).
 *
 * `createNode` and `updateNode` take `install: { appRef, agentRef }` in place of `memoryRef` (#2044, cor:agt:040:06).
 * The install memory, its gates, its authority and its creation on the first customisation are the App/Agent side's,
 * so the doors ask `core`'s optional slot `installTarget` (`../needs.ts`, "Where a write that names an App's install
 * memory runs", where the filler's contract is); `platform` fills it. With nothing filling it, a write that names
 * `install` is refused here with `core`'s own code, `INSTALL_TARGET_UNAVAILABLE`, and writes nothing (Holger,
 * 2026-12-15, turn 209: "A").
 */
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../api/graphql/schema/resolvers.helpers.js';
import { coreNeeds, type InstallTarget } from '../needs.js';

/** The refusal's code when the server has no App side to write an install memory. */
export const INSTALL_TARGET_UNAVAILABLE = 'INSTALL_TARGET_UNAVAILABLE';

const UNAVAILABLE = 'Writing into an App\'s install memory is not available on this server: it has no Apps. Name a memory with `memoryRef` instead.';

/**
 * Run `work` against the install memory `target` names, in the transaction the App/Agent side holds; `create` true
 * creates the memory on the first customisation.
 *
 * @throws `INSTALL_TARGET_UNAVAILABLE` when nothing fills the slot; else what the filler (or `work`) throws.
 */
export async function withInstallTarget<T>(
  ctx: Context,
  target: InstallTarget,
  work: (tx: Prisma.TransactionClient, txCtx: ContextBase, memory: { id: string }) => Promise<T>,
  options: { create: boolean },
): Promise<T> {
  const filled = coreNeeds.use('installTarget')();
  if (!filled) throw new GraphQLError(UNAVAILABLE, { extensions: { code: INSTALL_TARGET_UNAVAILABLE } });
  return filled.withInstallMemory(ctx, target, work, options);
}
