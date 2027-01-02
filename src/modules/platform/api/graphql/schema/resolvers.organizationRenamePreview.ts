/**
 * amalit-server#9898: `organizationRenamePreview(ref, urn)`, a read-only preview of renaming an organization to `urn`
 * (`lib/org/organizationRenamePreview.ts`). A query, not an option of the rename, so it cannot write. Only someone who may
 * rename the organization sees it: the rename's own gate (`requireOrganizationUpdateRight`), and anyone else gets the
 * rename's refusal. Its rate class is in `composition/rateClassTable.ts` (FAN_OUT_READS, count-only).
 */
import { requireOrganizationUpdateRight } from '../../../../auth/lib/org/organizationRenameGate.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { previewOrganizationRename } from '../../../lib/org/organizationRenamePreview.js';

export const organizationRenamePreviewQueries = {
  organizationRenamePreview: async (_: unknown, { ref, urn }: { ref: string; urn: string }, ctx: Context) => {
    const organizationId = await requireOrganizationUpdateRight(ctx, ref);
    return previewOrganizationRename(ctx.db, organizationId, urn);
  },
};
