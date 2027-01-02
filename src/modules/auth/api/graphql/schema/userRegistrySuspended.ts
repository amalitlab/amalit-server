/**
 * `User.registrySuspended` (amalit-server#8935, cor:acl:070:00): whether the identity is suspended in the network, from `users.registry_suspended_at`.
 * It does not say who suspended it: this server does not know. It answers the person themselves and a platform admin (an impersonation or a
 * worker's credential carries no platform role); everyone else gets `null`, not an error.
 */
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { areOrganizationMembershipsWithheld } from '../../../lib/auth/userOrganizationMembershipsGate.js';

type Ctx = AuthRequest;

/** The ids one request context still has to read, and the answer each is waiting for. */
interface Batch {
  waiting: Map<string, Array<(stamp: Date | null) => void>>;
  failed: Array<(error: unknown) => void>;
}

const pending = new WeakMap<object, Batch>();

/**
 * amalit-server#10020 (2): the column of a row the parent selected without it. Every such ask of one request context is collected until
 * the current turn of the event loop ends (GraphQL has then asked for the field of every item of the list) and answered by ONE read of
 * `users`, not one per user. An id with no row answers `null` (not suspended). A failed read, or one that throws before it starts (#10054),
 * fails every ask of that batch with its error. A batch belongs to one request context (keyed by the context object): another request's asks never join it.
 */
function readStamp(ctx: Ctx, userId: string): Promise<Date | null> {
  return new Promise((resolve, reject) => {
    let batch = pending.get(ctx);
    if (!batch) {
      const fresh: Batch = { waiting: new Map(), failed: [] };
      pending.set(ctx, (batch = fresh));
      setImmediate(() => {
        pending.delete(ctx);
        const ids = [...fresh.waiting.keys()];
        const failAll = (error: unknown) => { for (const fail of fresh.failed) fail(error); };
        // #10054 (BLIND F1 on #10025): a read that throws before it returns a promise fails the batch too. Left to escape, the throw would
        // be uncaught here (no caller is on this stack) and every ask of the batch would stay pending.
        try {
          ctx.db.user.findMany({ where: { id: { in: ids } }, select: { id: true, registrySuspendedAt: true } }).then(
            (rows) => {
              const stampOf = new Map(rows.map((r) => [r.id, r.registrySuspendedAt]));
              for (const [id, answers] of fresh.waiting) for (const answer of answers) answer(stampOf.get(id) ?? null);
            },
            failAll,
          // #10083 (BLIND F3 on #10065): a throw in the success handler above is not reached by `failAll` (the rejection handler of the same
          // `.then`); without this every ask of the batch would stay pending. An ask already answered ignores the later rejection.
          ).catch(failAll);
        } catch (error) {
          failAll(error);
        }
      });
    }
    batch.waiting.set(userId, [...(batch.waiting.get(userId) ?? []), resolve]);
    batch.failed.push(reject);
  });
}

/**
 * The same caller rule as `User.organizationMemberships` (one decision, `areOrganizationMembershipsWithheld`): the person on their own
 * credential (a session or their own user API key) and a platform admin read it; an impersonation, a worker or run, an App key and everyone
 * else get `null`.
 */
export async function userRegistrySuspended(user: { id: string; registrySuspendedAt?: Date | null }, _args: unknown, ctx: Ctx): Promise<boolean | null> {
  if (await areOrganizationMembershipsWithheld(ctx, user.id)) return null;
  // The parent row may have been selected without the column: read it then, batched across the request (#10020).
  const stamp = user.registrySuspendedAt !== undefined ? user.registrySuspendedAt : await readStamp(ctx, user.id);
  return stamp !== null;
}
