/**
 * #6405 (grants slice 1; hrn:node:hadronmemory.com:specs:cor:acl:140:03 "the use-recording door", Proposed): `recordGrantUse`, the ONE
 * GraphQL door by which a bound worker session records that it is about to use a grant for an act the server cannot see. The judging is
 * src/modules/platform/lib/grants/recordUse.ts (one transaction, the grant row locked, the supplied values judged against the signed terms
 * by the shared cover check); this file is the CALLER gate and the lock order, as `withdrawGrant`'s worker arm has them
 * (resolvers.grantManage.ts): the worker's assignment lock, the caller's memberships, the worker row, then the caller's session, judged
 * OPEN on the locked state, and the grant row last (the last lock the act takes); the session is judged once more before the spend.
 *
 * WHO. Only a worker session in its own App (`resolveGrantReader`: not an App key, a run, an impersonated session or a person). Everyone
 * else, and every grant the worker does not reach, answers GRANT_NOT_FOUND, as a missing grant does. Nothing is written on a refusal.
 */
import { GraphQLError } from 'graphql';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { AUTHORIZATION_DENIED_CODE } from '../../../../auth/lib/auth/authorizationDenied.js';
import { lockCallerSession } from './resolvers.instruction.js';
import { resolveGrantReader } from './resolvers.grant.js';
import { sessionOpen } from './resolvers.grantManage.js';
import { lockWorkersForAssignment } from '../../../lib/agentTasks/workerLock.js';
import { lockAppManagerMemberships } from '../../../lib/auth/appManagement.js';
import { resolveGrantRef } from '../../../lib/entityRef/grantRef.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { GrantUseRefusal, isValidUseDetail, isValidUseValues, recordGrantUse } from '../../../lib/grants/recordUse.js';

const refusal = (code: GrantUseRefusal['code']) => {
  const r = new GrantUseRefusal(code);
  return new GraphQLError(r.message, { extensions: { code: r.code } });
};

export const grantUseMutations = {
  recordGrantUse: async (_p: unknown, { grantRef, values, detail }: { grantRef: string; values: unknown; detail: string }, ctx: Context) => {
    // The shape of the input is judged before anything is read, so it tells nothing about any grant.
    if (typeof grantRef !== 'string' || !isValidUseValues(values) || !isValidUseDetail(detail)) throw refusal('BAD_USER_INPUT');
    const reader = await resolveGrantReader(ctx);
    if (!reader || !ctx.userId) throw refusal('GRANT_NOT_FOUND');
    let grantId: string;
    try {
      ({ id: grantId } = await resolveGrantRef(ctx.db, grantRef));
    } catch (e) {
      if (e instanceof UrnNotQualifiedError) throw e;
      if (!refNamesNothing(e)) throw e;
      throw refusal('GRANT_NOT_FOUND');
    }
    // The App must be live and installed, and the request a writable one (no impersonation, no refused session binding): a write on a
    // read-only footing is refused as a missing grant, as `withdrawGrant` refuses it. (Judged here, not through the task helpers of the
    // proj module this module may not import.)
    const app = await ctx.db.app.findUnique({ where: { id: reader.appId }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true } });
    if (!app || app.deletedAt || app.uninstalledAt || ctx.impersonation || ctx.sessionBindingRefused) throw refusal('GRANT_NOT_FOUND');
    const callerUserId = ctx.userId;
    try {
      return await withAuthorizedTx(
        ctx, [{ kind: 'app', id: reader.appId }],
        async (txCtx) => {
          // The gate again, under the anchor.
          const again = await resolveGrantReader(txCtx);
          if (!again || again.appId !== reader.appId || again.workerId !== reader.workerId) throw refusal('GRANT_NOT_FOUND');
        },
        async (tx, txCtx) => {
          if (!(await sessionOpen(tx, txCtx.sessionId))) throw refusal('GRANT_NOT_FOUND');
          const used = await recordGrantUse(tx, {
            reader, grantId, values, detail, sessionId: txCtx.sessionId ?? null,
            // Again after the grant row lock, which can wait past the session's hard expiry (#6484), as `withdrawGrant` does before its stamp.
            beforeSpend: async (t) => { if (!(await sessionOpen(t, txCtx.sessionId))) throw refusal('GRANT_NOT_FOUND'); },
          });
          return { grantId: used.grantId, uses: used.uses, usesRemaining: used.usesRemaining, expiresAt: used.expiresAt };
        },
        {
          // The same order as every worker write: the assignment lock, the memberships, the worker row, then the caller's session (fenced,
          // then judged OPEN on the locked state), and the grant row inside the work, last.
          afterLock: async (tx) => {
            await lockWorkersForAssignment(tx, [reader.workerId]);
            await lockAppManagerMemberships(tx, callerUserId, app);
            await tx.$queryRaw`SELECT id FROM workers WHERE id = ${reader.workerId} FOR SHARE`;
            await lockCallerSession(tx, ctx.sessionId);
            if (!(await sessionOpen(tx, ctx.sessionId))) throw refusal('GRANT_NOT_FOUND');
          },
        },
      );
    } catch (e) {
      if (e instanceof GrantUseRefusal) throw refusal(e.code);
      // The anchor's and the caller gate's denial, known by its code and never by its words (#6484).
      if (e instanceof GraphQLError && e.extensions?.code === AUTHORIZATION_DENIED_CODE) throw refusal('GRANT_NOT_FOUND');
      throw e;
    }
  },
};
