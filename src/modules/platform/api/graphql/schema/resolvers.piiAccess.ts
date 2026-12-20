/**
 * #6321: an App's personal-data access record over GraphQL: the list of watched paths and tools, the named security
 * reviewers, the append door the harness hooks call, and the log. Who may do what is `lib/piiAccess/access.ts`; every write
 * judges its caller again inside its own transaction, under the App's authority locks.
 */
import { GraphQLError } from 'graphql';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { AUTHORIZATION_DENIED_CODE } from '../../../../auth/lib/auth/authorizationDenied.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { admitOperationRate, admitPiiAccessAppendRate } from '../../../../auth/lib/rateLimit/index.js';
import { userUrn } from '../../../../auth/lib/userHandle.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { refNamesNothing } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { appAnchors } from '../../../lib/secrets/access.js';
import {
  administeredOrgIds, appNotFound, eligibleReviewers, piiAppId, requireLogReader, requireRecorder, requireRecordReader, requireSettingsManager, type PiiApp,
} from '../../../lib/piiAccess/access.js';
import { badInput, checkedEntry, checkedList, MAX_REVIEWERS, type PiiAccessEntryInput, type PiiAccessListEntry } from '../../../lib/piiAccess/input.js';
import { appendEntry, lockPiiSettings, readDeletedApps, readList, readRecords, replaceList, replaceReviewers, visibleNames } from '../../../lib/piiAccess/store.js';
import { appRateIdentity } from './resolvers.secret.js';

/** The App's authority lost between the gate and the lock reads as the gate's own refusal. */
async function concealed<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code === AUTHORIZATION_DENIED_CODE) throw appNotFound();
    throw e;
  }
}

/** A reviewer who cannot be named: an outsider, a former member and an unknown person read alike. */
const notEligible = () => new GraphQLError('A security reviewer must be a member of the App\'s organization or, for a person-owned App, its owner or a member of the App.',
  { extensions: { code: 'SECURITY_REVIEWER_NOT_ELIGIBLE' } });

/** The `seq` an `after` argument names, or null without one. */
function cursorOf(after?: string | null): bigint | null {
  if (after == null) return null;
  if (!/^[0-9]{1,18}$/.test(after)) throw badInput('after is not a cursor of this list.');
  return BigInt(after);
}

async function reviewersOf(ctx: Context, app: PiiApp) {
  const named = await ctx.db.appSecurityReviewer.findMany({ where: { appId: app.id }, select: { user: { select: { id: true, name: true, handle: true } } }, orderBy: { userId: 'asc' } });
  const live = await eligibleReviewers(ctx.db, app, named.map((n) => n.user.id));
  const people = named.map((n) => n.user).filter((u) => live.has(u.id));
  const names = await visibleNames(ctx, people);
  return people.map((u) => ({ userId: u.id, name: names.get(u.id) ?? null, urn: userUrn(u.handle) }));
}

export const piiAccessQueries = {
  appPiiAccessList: async (_: unknown, args: { appRef: string }, ctx: Context) => {
    const appId = await piiAppId(ctx, args.appRef);
    // The hook reads the list as it records. A manager or a named reviewer need not take part in the App.
    try {
      await requireRecorder(ctx, appId);
    } catch (e) {
      if (!(e instanceof GraphQLError) || e.extensions?.code !== 'APP_NOT_FOUND') throw e;
      await requireLogReader(ctx, appId);
    }
    await admitOperationRate(ctx, ctx.db, 'OTHER_READS', appRateIdentity(ctx));
    return readList(ctx.db, appId);
  },
  appSecurityReviewers: async (_: unknown, args: { appRef: string }, ctx: Context) => {
    const { app } = await requireSettingsManager(ctx, await piiAppId(ctx, args.appRef));
    await admitOperationRate(ctx, ctx.db, 'OTHER_READS', appRateIdentity(ctx));
    return reviewersOf(ctx, app);
  },
  piiAccessRecords: async (_: unknown, args: { appRef: string; limit?: number | null; after?: string | null }, ctx: Context) => {
    const appId = await requireRecordReader(ctx, args.appRef);
    const after = cursorOf(args.after);
    await admitOperationRate(ctx, ctx.db, 'OTHER_READS', appRateIdentity(ctx));
    return readRecords(ctx, appId, clampListTake(args.limit), after);
  },
  deletedAppsWithPiiAccessRecord: async (_: unknown, args: { limit?: number | null; after?: string | null }, ctx: Context) => {
    const userId = await requirePersonAsThemselves(ctx, appNotFound);
    if (ctx.appKeyId) throw appNotFound();
    const after = cursorOf(args.after);
    await admitOperationRate(ctx, ctx.db, 'OTHER_READS', appRateIdentity(ctx));
    return readDeletedApps(ctx.db, userId, await administeredOrgIds(ctx.db, userId), clampListTake(args.limit), after);
  },
};

export const piiAccessMutations = {
  setAppPiiAccessList: async (_: unknown, args: { appRef: string; entries: PiiAccessListEntry[] }, ctx: Context) => {
    const { app, userId } = await requireSettingsManager(ctx, await piiAppId(ctx, args.appRef));
    const entries = checkedList(args.entries);
    await admitOperationRate(ctx, ctx.db, 'WRITES', appRateIdentity(ctx));
    return concealed(withAuthorizedTx(ctx, appAnchors(app),
      async (txCtx) => { await requireSettingsManager(txCtx as Context, app.id); },
      (tx) => replaceList(tx, app.id, entries, userId),
      { afterAnchors: (tx) => lockPiiSettings(tx, app.id) }));
  },
  setAppSecurityReviewers: async (_: unknown, args: { appRef: string; userRefs: string[] }, ctx: Context) => {
    const { app, userId } = await requireSettingsManager(ctx, await piiAppId(ctx, args.appRef));
    if (args.userRefs.length > MAX_REVIEWERS) throw badInput(`An App may name at most ${MAX_REVIEWERS} security reviewers.`);
    await admitOperationRate(ctx, ctx.db, 'WRITES', appRateIdentity(ctx));
    const named = new Set<string>();
    for (const ref of args.userRefs) {
      try {
        named.add((await resolveUserRef(ctx.db, ref)).id);
      } catch (e) {
        if (refNamesNothing(e)) throw notEligible();
        throw e;
      }
    }
    const userIds = [...named].sort();
    return concealed(withAuthorizedTx(ctx, appAnchors(app),
      async (txCtx) => { await requireSettingsManager(txCtx as Context, app.id); },
      async (tx, txCtx) => {
        if ((await eligibleReviewers(tx, app, userIds)).size !== userIds.length) throw notEligible();
        await replaceReviewers(tx, app.id, userIds, userId);
        return reviewersOf(txCtx as Context, app);
      },
      { afterAnchors: (tx) => lockPiiSettings(tx, app.id) }));
  },
  recordPiiAccess: async (_: unknown, args: { appRef: string; entry: PiiAccessEntryInput }, ctx: Context) => {
    // The entry is judged before the App is looked up, so a refused entry says nothing about the App.
    const entry = checkedEntry(args.entry);
    const { app, actor } = await requireRecorder(ctx, await piiAppId(ctx, args.appRef), args.entry.sessionId);
    await admitPiiAccessAppendRate(ctx.db, 'workerId' in actor ? `WORKER:${actor.workerId}` : `USER:${actor.actorUserId}`);
    // The actor stored is the one judged under the locks.
    let stored = actor;
    return concealed(withAuthorizedTx(ctx, appAnchors(app),
      async (txCtx) => { stored = (await requireRecorder(txCtx as Context, app.id, args.entry.sessionId)).actor; },
      (tx) => appendEntry(tx, app.id, entry, stored)));
  },
};
