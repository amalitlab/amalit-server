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

export async function listedChannelsWhere(ctx: Context, narrowing: ListedChannelsNarrowing = {}): Promise<Prisma.ChannelWhereInput> {
  // The caller's readable-memory clause: always a list-backed filter, never an unrestricted principal (#3921).
  const memoryWhere: Prisma.MemoryWhereInput[] = [{ deletedAt: null }, { id: { in: await getAccessibleMemoryIds(ctx) } }];
  if (narrowing.scopedOrgId) memoryWhere.push({ organizationId: narrowing.scopedOrgId });
  if (narrowing.memoryId) memoryWhere.push({ id: narrowing.memoryId });
  if (narrowing.appId) memoryWhere.push({ appId: narrowing.appId });
  return { deletedAt: null, memory: { AND: memoryWhere } };
}
