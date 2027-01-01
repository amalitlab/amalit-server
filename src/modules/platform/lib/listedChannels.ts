/**
 * The Channels a caller is listed (amalit-server#8504): the ONE predicate behind `Query.channels` and
 * `NodeFilter.excludeChannelRoots` on `appNodes` / `appNodesPage`, so the App page's two lists (its Channels, and its
 * other chat roots) cannot drift apart. A Channel is listed when it is live and its host memory is live and readable by
 * the caller (cor:acl:030:01: reads follow the host memory), narrowed by the given organization, memory and App.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { type Context, getAccessibleMemoryIds } from '../../core/api/graphql/schema/resolvers.helpers.js';

export type ListedChannelsNarrowing = {
  /** Only Channels whose host memory belongs to this organization. */
  scopedOrgId?: string | null;
  /** Only Channels in this memory. */
  memoryId?: string | null;
  /** Only Channels whose host memory carries this `appId` (what `channels(filter: {appRef})` lists). */
  appId?: string | null;
};

/** Null-safe under NOT: a caller may read it as `NOT { channel: { is: <this> } }`. */
export async function listedChannelsWhere(ctx: Context, narrowing: ListedChannelsNarrowing = {}): Promise<Prisma.ChannelWhereInput> {
  // The caller's readable-memory clause: always a list-backed filter, never an unrestricted principal (#3921).
  const memoryWhere: Prisma.MemoryWhereInput[] = [{ deletedAt: null }, { id: { in: await getAccessibleMemoryIds(ctx) } }];
  // Each comparison of a NULLABLE column carries its `IS NOT NULL` beside it. `appNodesRead` reads this predicate under
  // NOT (a LEFT JOIN from the node), where `app_id = $1` on a memory with no appId is NULL, NOT NULL is NULL, and the row
  // would vanish from the page (findings:prisma-not-over-nullable-column-drops-null-rows). With the guard the conjunction
  // is false there, and NOT of it is true. A positive read (`channels`) answers the same with or without it.
  if (narrowing.scopedOrgId) memoryWhere.push({ organizationId: { not: null } }, { organizationId: narrowing.scopedOrgId });
  if (narrowing.memoryId) memoryWhere.push({ id: narrowing.memoryId });
  if (narrowing.appId) memoryWhere.push({ appId: { not: null } }, { appId: narrowing.appId });
  // #8890: a team Channel only. A chatbot chat (`AGENT_CHAT`) is listed by `myChats`, and its root stays on the App page's
  // list of other chat roots. `kind` is not nullable, so NOT of the conjunction stays exact.
  return { deletedAt: null, kind: 'CHAT', memory: { AND: memoryWhere } };
}
