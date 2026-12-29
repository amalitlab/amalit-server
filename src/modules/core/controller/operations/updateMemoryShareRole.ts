/**
 * updateMemoryShareRole — spec 023-app-shape US3 (T041).
 *
 * Updates the role and/or end time on an existing MemoryShare row (#7258: a left-out role is kept, so an end-time change
 * never rewrites a role another write set in between). Rejects with a
 * typed not-found error if the row doesn't exist (use
 * createMemoryShare to upsert).
 *
 * The caller-authority guard lives in the resolver; see
 * `createMemoryShare.ts` for the policy context.
 *
 * Race-safe: rather than a pre-check (which would be racy with a
 * concurrent revoke), the update runs directly and Prisma's P2025
 * "record to update not found" gets translated to the typed error.
 */

import { Prisma, type MemoryShareRole, type MemoryShare } from '../../../../generated/prisma/index.js';
import { requireFutureShareEnd } from '../../lib/memoryShareEnd.js';
import { refuseShareOnEncryptedMemory } from './createMemoryShare.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

export class MemoryShareNotFoundError extends Error {
  constructor(memoryId: string, granteeId: string) {
    super(
      `No MemoryShare row exists for (memoryId=${memoryId}, granteeId=${granteeId}).`,
    );
    this.name = 'MemoryShareNotFoundError';
  }
}

export async function updateMemoryShareRole(
  db: DbClient,
  args: {
    memoryId: string;
    granteeId: string;
    /** #7258: `undefined` keeps the stored role (as `endsAt` does); the resolver refuses a call that gives neither. */
    role?: MemoryShareRole;
    /** #6561: `undefined` leaves the end time, `null` clears it, a future date sets it (renewing a lapsed share). */
    endsAt?: Date | null;
    actorId: string;
  },
): Promise<MemoryShare> {
  try {
    // #6909: never on an encrypted memory, under the caller's memory row lock (see createMemoryShare).
    await refuseShareOnEncryptedMemory(db, args.memoryId);
    // #6561: judged at the write, inside the caller's transaction and after its row-lock wait (see createMemoryShare).
    await requireFutureShareEnd(db, args.endsAt);
    return await db.memoryShare.update({
      where: {
        memoryId_granteeId: { memoryId: args.memoryId, granteeId: args.granteeId },
      },
      data: { ...(args.role !== undefined ? { role: args.role } : {}), ...(args.endsAt !== undefined ? { endsAt: args.endsAt } : {}), updatedBy: args.actorId },
    });
  } catch (e) {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2025'
    ) {
      throw new MemoryShareNotFoundError(args.memoryId, args.granteeId);
    }
    throw e;
  }
}
