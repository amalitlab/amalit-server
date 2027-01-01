/**
 * The agent-addressed (v1) asset doors: `Query.agentAssets` and `Mutation.setAgentAssetUploadEnabled`. The third,
 * `Mutation.beginAssetUpload` (agentUrn), was removed from the API (#6153, Holger's answer A to QLE): the
 * memory-addressed `beginAssetUploadV2` in `core` does the same job.
 *
 * Moved verbatim out of `core`'s `assetQueries` (resolvers.query.asset.ts) and `assetMutations`
 * (resolvers.mutation.asset.ts) (#6153): they address an Agent, list or toggle through `platform`'s operations and pick
 * the Agent's writable linked memory, and the memory layer imports nothing from the modules above it. The memory-addressed
 * (v2) doors stay in `core`. The composed `Query` and `Mutation` maps spread these maps; the fields, their gates and their
 * answers are unchanged.
 */
import { AssetUploadError } from '../../../../core/controller/operations/beginAssetUpload.js';
import { listAgentAssets } from '../../../controller/operations/listAgentAssets.js';
import { setAgentAssetUploadEnabled, SetAssetEnabledError } from '../../../controller/operations/setAgentAssetUploadEnabled.js';
import { type Context, isOrgAdminForCaller } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireReadableAgentForAssetOp, resolveAssetTargetMemoryId } from './resolvers.helpers.agentAsset.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';

export const agentAssetQueries = {
    agentAssets: async (
      _: unknown,
      input: {
        agentUrn: string;
        mimeType?: string;
        skip?: number;
        count?: number;
        includeDeleted?: boolean;
      },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      // #876 (HIGH) — see memoryAssets in core's resolvers.query.asset.ts (it sat below this one before #6153 moved
      // the agent asset queries up to platform). This one resolves the target's
      // private per-user holding memory (userMemoryOfAgentId + createdBy) and
      // then filters `uploadedBy: caller.userId`, so every row is by
      // construction identity-scoped to the target.
      if (ctx.impersonation) throw forbiddenError();
      // #1946: an Agent the caller can't read answers the op's own "agent not found".
      await requireReadableAgentForAssetOp(ctx, input.agentUrn, () => new AssetUploadError('NOT_FOUND', 'agent not found'));
      const result = await listAgentAssets(
        ctx.db,
        { userId: ctx.userId, appId: ctx.appId },
        input,
        (client, agentId, userId) => resolveAssetTargetMemoryId(client, agentId, userId, ctx.appId),
      );
      return {
        assets: result.assets,
        total: result.total,
        hasMore: result.hasMore,
      };
    },
};

export const agentAssetMutations = {
    setAgentAssetUploadEnabled: async (
      _: unknown,
      { input }: { input: { agentRef: string; enabled: boolean } },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      // #1946: an Agent the caller can't read answers the op's own "agent not
      // found", never PERMISSION_DENIED or the user-owned message.
      await requireReadableAgentForAssetOp(ctx, input.agentRef, () => new SetAssetEnabledError('NOT_FOUND', 'agent not found'));
      return setAgentAssetUploadEnabled(
        ctx.db,
        { userId: ctx.userId },
        input,
        isOrgAdminForCaller(ctx),
      );
    },
};
