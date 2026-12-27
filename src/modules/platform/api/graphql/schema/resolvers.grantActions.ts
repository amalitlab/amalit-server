/**
 * #3708 (Grants S1c; hrn:node:hadronmemory.com:specs:cor:acl:140:02, ruling 0255 item 2, cor:api:120): `grantActions(appRef:)` and
 * `action(appRef:, ref:)`, the read of the action registry for anyone IN the named App. Read only: no MCP tool, no write surface, no summary.
 *
 * WHO. The App is named, never inferred. Admitted: the shared participation predicate (`resolveTaskActor`, the one predicate task
 * reads use under cor:agt:050:21: a participating person, or a bound worker of that App) AND two added guards, judged BEFORE it: the
 * request is not an impersonated session (the predicate admits an impersonated participant and leaves the check to the write path) and
 * is not a headless run (a run is attributable to an agent, not to a participant; ruling 0255 item 21). An App key has no actor here, and is refused by name (QAAM A).
 * Every refusal (no principal, a non-participant, an unknown, malformed or soft-deleted App, another App's or a retired worker, an App
 * key, a run, an impersonated session) is the SAME empty page / null: never an error, so the answer discloses no App and no count.
 * One exception (#8369, QAAL A): a legacy URN that several live Apps claim is the ambiguity refusal for a participant of at least one claimant.
 */
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { getAction, listActions } from '../../../lib/grants/actionRead.js';
import { type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { clampListTake } from '../../../../../shared/api/graphql/listTake.js';
import { resolveTaskActor } from './appAccessGate.js';
import { resolveLiveApp } from './resolvers.grantManage.js';

/** Whether this request may read the action list of the named App (see the module comment). Never throws a refusal. */
async function mayReadActions(ctx: Context, appRef: unknown): Promise<boolean> {
  if (typeof appRef !== 'string' || appRef.length === 0) return false;
  if (ctx.impersonation || isRunPrincipal(ctx)) return false;
  // #8369 (QAAM A, cor:acl:140:02): an App key reads no action list. Refused here by name, before the App is looked up, not by
  // falling through the participation predicate (which has no actor for it); the same empty page / null as every refusal.
  if (ctx.appKeyId) return false;
  // #8369 (QAAL A, cor:urn:030:02, ruling 0221): an ambiguous legacy App URN is the ambiguity refusal for a caller this door admits
  // at ANY claimant (a participant of one), and the empty page / null for a caller it admits at none. Never the one claimant.
  const app = await resolveLiveApp(ctx, appRef, async (claimant) => (await resolveTaskActor(ctx, claimant)) !== null);
  return app !== null && (await resolveTaskActor(ctx, app)) !== null;
}

export const grantActionQueries = {
  grantActions: async (_p: unknown, { appRef, limit, offset }: { appRef: string; limit?: number | null; offset?: number | null }, ctx: Context) => {
    if (!(await mayReadActions(ctx, appRef))) return { items: [], total: 0 };
    return listActions(ctx.db, { take: clampListTake(limit), skip: Math.max(0, offset ?? 0) });
  },
  action: async (_p: unknown, { appRef, ref }: { appRef: string; ref: string }, ctx: Context) => {
    if (!(await mayReadActions(ctx, appRef))) return null;
    return typeof ref === 'string' ? getAction(ctx.db, ref) : null;
  },
};

/** #5412: a stored parameter carries `optional` only when true (src/lib/grants/actions.ts), so its absence reads as false. */
export const grantActionParameterResolvers = {
  optional: (p: { optional?: unknown }) => p.optional === true,
};
