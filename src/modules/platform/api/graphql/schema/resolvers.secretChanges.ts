/** #3999; cor:sec:070:02. Request polling and withdrawal disclose only to the requester acting as themselves. */
import { type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import { GraphQLError } from 'graphql';
import { requirePersonOnlyAct } from '../../../../auth/lib/auth/personAsThemselves.js';
import { visibleChange, type ChangeRequest, type VisibleChangeRow } from '../../../lib/secrets/changeRequests.js';
import { signingSurfacePolicy } from '../../../../auth/lib/signing/surface.js';
import { admitOperationRate } from '../../../../auth/lib/rateLimit/index.js';
import { appRateIdentity } from './resolvers.secret.js';
/** The most rows one list answers: above the per-requester caps (2 and 20 per App), so a requester is not cut short in practice. */
const SECRET_CHANGE_LIST_MAX = 100;
/** One row of `secretChangeRequestsPage`: `total` on every row, the request columns null on the empty-page row the LEFT JOIN yields. */
type PageRow = { total: number; now: Date | null } & { [K in keyof VisibleChangeRow]: VisibleChangeRow[K] | null };
const absent = () => new GraphQLError('Secret change request not found.', { extensions: { code: 'NOT_FOUND' } });
async function person(ctx: Context) {
 if (!signingSurfacePolicy().signing || ctx.appKeyId) throw absent();
 return requirePersonOnlyAct(ctx, 'secret.change', absent);
}
export const secretChangeQueries = {
 secretChangeRequest: async (_: unknown, { id }: { id: string }, ctx: Context) => {
  let userId: string;
  try { userId = await person(ctx); } catch (e) { if (e instanceof GraphQLError && e.extensions.code === 'NOT_FOUND') return null; throw e; }
  const [r] = await ctx.db.$queryRaw<ChangeRequest[]>`SELECT id,state,operation,created_at,expires_at FROM secret_change_requests WHERE id=${id} AND requester_id=${userId}`;
  if (!r) return null;
  const [{ now }] = await ctx.db.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  return visibleChange(r, now);
 },
 // #5611 (cor:sec:070:02, Proposed "Listing one's own open requests"): the caller's own OPEN requests, newest first. Same gate as the single read:
 // every caller that is not a person acting as themselves (worker, App key, impersonation, signing off) and every person with none get the same
 // empty answer, never an error. Like the single read it takes no rate admission (a read; only the withdrawal is admitted). "Open" is the single
 // read's own judgement on the database clock, so an unswept expired request is not listed. It carries the single read's fields, never the staged value.
 secretChangeRequests: async (_: unknown, __: unknown, ctx: Context) => {
  let userId: string;
  try { userId = await person(ctx); } catch (e) { if (e instanceof GraphQLError && e.extensions.code === 'NOT_FOUND') return []; throw e; }
  // ONE clock reading per call (#5620 blind P2-1): the CTE's `now` both filters and is what `visibleChange` judges each row by, so a row
  // selected as open can never be presented as expired. A second read would let a request that lapsed in between come back as 'expired'.
  const rows = await ctx.db.$queryRaw<Array<ChangeRequest & { now: Date }>>`WITH t AS (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now)
   SELECT r.id,r.state,r.operation,r.created_at,r.expires_at,t.now FROM secret_change_requests r, t
   WHERE r.requester_id=${userId} AND r.state='open' AND r.expires_at > t.now ORDER BY r.created_at DESC, r.id DESC LIMIT ${SECRET_CHANGE_LIST_MAX}`;
  return rows.map((r) => visibleChange(r, r.now));
 },
 // #9341 (#2213 S5, cor:api:120:04): `secretChangeRequests` as a page: the same gate (anyone who is not a person acting as themselves gets an empty
 // page with total 0, never an error), the same open-on-one-clock judgement and order, without the cut at 100. The total and the page are one statement,
 // so they share the clock and agree. `limit` defaults to 20 here (the list cuts at 100).
 secretChangeRequestsPage: async (_: unknown, a: { limit?: number | null; offset?: number | null }, ctx: Context) => {
  const { take, skip } = pageArgs(a);
  let userId: string;
  try { userId = await person(ctx); } catch (e) { if (e instanceof GraphQLError && e.extensions.code === 'NOT_FOUND') return pageEnvelope([], 0, skip); throw e; }
  const rows = await ctx.db.$queryRaw<PageRow[]>`WITH t AS (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now),
   m AS (SELECT r.id,r.state,r.operation,r.created_at,r.expires_at,t.now FROM secret_change_requests r, t
    WHERE r.requester_id=${userId} AND r.state='open' AND r.expires_at > t.now)
   SELECT c.total, p.* FROM (SELECT count(*)::int AS total FROM m) c
   LEFT JOIN LATERAL (SELECT * FROM m ORDER BY created_at DESC, id DESC LIMIT ${take} OFFSET ${skip}) p ON true`;
  const total = rows[0]?.total ?? 0;
  const items = rows.flatMap((r) => (r.id === null || r.state === null || r.operation === null || r.created_at === null || r.expires_at === null || r.now === null ? []
    : [visibleChange({ id: r.id, state: r.state, operation: r.operation, created_at: r.created_at, expires_at: r.expires_at }, r.now)]));
  return pageEnvelope(items, total, skip);
 },
};
export const secretChangeMutations = {
 withdrawSecretChangeRequest: async (_: unknown, { id }: { id: string }, ctx: Context) => {
  // #4717 item 5: admitted like every sibling secret write, before anything is read; a refused withdraw changes nothing.
  await admitOperationRate(ctx, ctx.db, 'WRITES', appRateIdentity(ctx));
  const userId = await person(ctx);
  return ctx.db.$transaction(async(tx) => {
   const [r] = await tx.$queryRaw<ChangeRequest[]>`SELECT id,state,expires_at FROM secret_change_requests WHERE id=${id} AND requester_id=${userId} FOR UPDATE`;
   if(!r)throw absent();
   if(r.state!=='open')return false;
   // #5334 (cor:sec:070:02, Decided): the expiry is judged on the database clock inside this lock. A request that expired while open
   // is recorded as expired, and the answer is false: nothing was withdrawn. Only a live request answers true.
   const [ended] = await tx.$queryRaw<Array<{ state: string }>>`UPDATE secret_change_requests SET state=CASE WHEN expires_at <= (clock_timestamp() AT TIME ZONE 'UTC') THEN 'expired' ELSE 'withdrawn' END,
    ended_at=(clock_timestamp() AT TIME ZONE 'UTC') WHERE id=${id} RETURNING state`;
   return ended?.state==='withdrawn';
  });
 },
};
