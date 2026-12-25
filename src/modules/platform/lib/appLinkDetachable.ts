/**
 * #6959 (follow-up of #6937 WORKER2 F1; cor:dmo:060:22 V106): "an App's links can be detached now", in ONE place for the memory-side
 * list (`Memory.appLinksPage`) and `detachMemoryFromApp`.
 *
 * Detach writes through `withAuthorizedTx` with the App's anchors (`detachAnchorsOfApp`): the anchor of the App refuses an App that
 * is deleted or uninstalled, the anchor of its organization one that is deleted, the anchor of its owning user one that is
 * deleted. `DETACHABLE_APP_WHERE` is the same judgement as a filter on the App, so the list leaves out exactly the links detach
 * would refuse (they grant nothing); a reinstalled App's links are listed again. Change one and the other in this file.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import type { AuthorityAnchor } from '../../auth/lib/auth/authorityAnchors.js';

/** The App rows whose links can be detached now. */
export const DETACHABLE_APP_WHERE = {
  deletedAt: null,
  uninstalledAt: null,
  AND: [
    { OR: [{ organizationId: null }, { organization: { deletedAt: null } }] },
    { OR: [{ ownerUserId: null }, { ownerUser: { deletedAt: null } }] },
  ],
} satisfies Prisma.AppWhereInput;

/** The anchors detach holds for the App; each refuses (FORBIDDEN) when the row it names is not live. */
export function detachAnchorsOfApp(app: { id: string; organizationId: string | null; ownerUserId: string | null }): AuthorityAnchor[] {
  return [
    { kind: 'app', id: app.id },
    ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
    ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
  ];
}
