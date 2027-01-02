/**
 * amalit-server#9906 slice C (hrn:node:hadronmemory.com:specs:cor:dmo:060:20; Xabat's ruling 1, conditions 12 to 14): the one door that makes the App key
 * that reads its owner's private memory and writes nothing (`hdr_appr_`, `AppKey.readsPrivateMemory`).
 *
 * Only the owner, signed in as themselves with a fresh sign-in (`requireFreshPortalPerson`: no user API key, App key, worker session, run or
 * impersonation, a sign-in no more than ten minutes old), and only for an App that is a person's own and is theirs. Everyone else, and an App that
 * does not exist, gets the one refusal. The rest is `createAppKey`'s: the App's and the owner's anchors, the issuer gate judged again under them,
 * the raw key returned once and only its hash and preview stored. The creation audit row commits with the key. The key it makes writes nothing
 * anywhere (slice A) and reads nothing while another member is in the App or after any of its endings (slice B).
 */
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireFreshPortalPerson } from '../../../../auth/lib/auth/freshPortalSignIn.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { createAppKeyRow, lockAppKeyManagerMemberships, newAppKeyMaterial, requireAppKeyIssuer } from './appKeyManagement.js';

type KeyApp = { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt: Date | null; uninstalledAt: Date | null };

/** A person's own App, and this person's: the only App the key is made for. */
export const isOwnersOwn = (app: KeyApp | null | undefined, userId: string): app is KeyApp =>
  !!app && app.organizationId === null && app.ownerUserId === userId && !app.deletedAt && !app.uninstalledAt;

export const appKeyReadsPrivateMutations = {
  createAppKeyReadingPrivateMemory: async (_: unknown, { appRef, label }: { appRef: string; label?: string | null }, ctx: Context) => {
    const userId = await requireFreshPortalPerson(ctx);
    // An App that does not exist, one that is an organization's, one that is someone else's: one answer.
    const resolved = await resolveAppRef(ctx.db, appRef).catch(() => null);
    const app = resolved ? await ctx.db.app.findUnique({ where: { id: resolved.id } }) : null;
    if (!isOwnersOwn(app, userId)) throw authorizationDenied();
    await requireAppKeyIssuer(ctx, app, 'app-key.mint');
    const material = newAppKeyMaterial(true);
    const made = await withAuthorizedTx(
      ctx,
      [{ kind: 'app', id: app.id }, { kind: 'user', id: userId }],
      async (txCtx) => {
        const current = await txCtx.db.app.findUnique({ where: { id: app.id } });
        if (!isOwnersOwn(current, userId)) throw authorizationDenied();
        await requireAppKeyIssuer(txCtx, current, 'app-key.mint');
      },
      async (tx) => {
        const key = await createAppKeyRow(tx, { appId: app.id, label: label ?? null, createdBy: userId, material, readsPrivateMemory: true });
        await tx.appKeyPrivateReadAudit.create({ data: { id: generateId(), appId: app.id, appKeyId: key.id, actorUserId: userId } });
        // Whether it reads right now: only while the owner is the App's only member (ruling 4). Counted under the anchors, with the key.
        const others = await tx.appMember.count({ where: { appId: app.id, userId: { not: userId } } });
        return { key, readsNow: others === 0 };
      },
      { afterLock: async (tx) => { await lockAppKeyManagerMemberships(tx, ctx, app); } },
    );
    return { key: made.key, rawKey: material.rawKey, readsNow: made.readsNow };
  },
};
