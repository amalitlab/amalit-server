import { Prisma } from '../../../generated/prisma/index.js';
import { GraphQLError } from 'graphql';
import { isDeadlock } from '../../../shared/lib/serializableRetry.js';

/**
 * #1753 — Postgres picked this transaction as a deadlock victim (SQLSTATE
 * 40P01). Raw `SELECT … FOR UPDATE/SHARE` statements surface it as Prisma
 * P2010 with `meta.code`, a model operation as P2034.
 *
 * #5855: a deadlock raised inside a TYPED query (an update whose root-page trigger's `UPDATE memories` waits) arrives as
 * `PrismaClientUnknownRequestError`, neither P2010 nor P2034. The P2010 and typed-query forms are judged by the one shared
 * {@link isDeadlock} (#5798), never a second string match; P2034 stays matched here only, because this predicate MAPS a
 * conflict to a typed refusal, where `isDeadlock` RETRIES and so must not take P2034's write conflicts.
 */
export function isDeadlockVictim(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2034') return true;
  return isDeadlock(e);
}

/**
 * Runs a memory-writing transaction and reports a deadlock victim as the
 * documented, retryable MEMORY_WRITE_CONFLICT instead of a raw 40P01 / 500.
 * The lock order (memory, then node) is what prevents the known cycle with
 * promotion; this is the net under any ordering we have not found.
 */
export async function mapDeadlockToWriteConflict<T>(memoryId: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (isDeadlockVictim(e)) {
      throw new GraphQLError('Memory write conflicted with a concurrent operation; retry.', {
        extensions: { code: 'MEMORY_WRITE_CONFLICT', memoryId },
      });
    }
    throw e;
  }
}

/**
 * #1777 D1777-fence: the MCP twin of {@link mapDeadlockToWriteConflict}. A tool handler turns this into the typed,
 * retryable `[memory_write_conflict]` refusal; `memoryId` names the first operand only and a P2034 is not proof of a
 * deadlock (#1776). Not used inside a delegated `opts.transaction`, whose outer owner maps. The tools that map it, through
 * {@link mapDeadlockToMemoryWriteConflictError}, are `amalit_create_node` and `amalit_update_node` (`nodeWriteTools.ts`),
 * `amalit_create_parent_node` (`parentNodeTools.ts`) and `amalit_move_node` (`nodeDeleteMoveTools.ts`); each handler turns it
 * into the refusal. Another tool's deadlock victim is not mapped here: a tool that takes the same locks must wrap its transaction too.
 */
export class MemoryWriteConflictError extends Error {
  constructor(readonly memoryId: string) {
    super('[memory_write_conflict] Memory write conflicted with a concurrent operation; retry.');
  }
}

export async function mapDeadlockToMemoryWriteConflictError<T>(memoryId: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (isDeadlockVictim(e)) throw new MemoryWriteConflictError(memoryId);
    throw e;
  }
}
