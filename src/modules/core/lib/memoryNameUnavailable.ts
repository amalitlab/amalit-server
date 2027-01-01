import { GraphQLError } from 'graphql';
import { AUTHORIZATION_DENIED_CODE } from '../../auth/lib/auth/authorizationDenied.js';
import { requireOrgAction, type OrgActionCaller } from '../../auth/lib/auth/orgAction.js';

/** The code of {@link memoryNameUnavailable}. */
export const MEMORY_NAME_UNAVAILABLE = 'MEMORY_NAME_UNAVAILABLE';

/**
 * The one refusal for a memory address that a memory already holds (hadron-internal#71): createMemory with a supplied
 * slug, cloneMemory, extractParentNodeToMemory and the updateMemory rename, from each door's pre-check and from its
 * write when the holder committed after that read. Every door builds it here, so the answer is byte-equal for every holder (the caller's own,
 * one they can read, one they cannot, a deleted one they may not reclaim) and whatever the timing.
 *
 * It names no URN, slug, holder or class, and not the slug the caller sent
 * (hrn:node:hadronmemory.com:specs:cor:api:140:03). A supplied slug that is refused still differs from one that is
 * accepted; no wording can hide that while addresses are unique. A derived slug never meets it: it skips held
 * addresses instead (hrn:node:hadronmemory.com:specs:cor:urn:010:01).
 */
export function memoryNameUnavailable(): GraphQLError {
  return new GraphQLError('That name can\'t be used for a memory here. Choose another one.', {
    extensions: { code: MEMORY_NAME_UNAVAILABLE },
  });
}

/**
 * Runs a clone or extract whose target address passed the door's pre-check, and answers {@link memoryNameUnavailable}
 * when the insert meets a holder that committed after that read. `isAddressClash` must match only the memory URN
 * unique (`isUrnUniqueViolationOf(e, ['Memory'])`); every other error is thrown as it came.
 */
export async function refuseLateMemoryAddressHolder<T>(
  isAddressClash: (err: unknown) => boolean,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (isAddressClash(err)) throw memoryNameUnavailable();
    throw err;
  }
}

/**
 * The authority to take over the address of a deleted org-owned memory: `memory.create` in `orgId`, as createMemory's
 * org-shared arm takes it (hadron-internal#78). A caller without it gets {@link memoryNameUnavailable}, the refusal of every
 * other holder they may not take (hadron-internal#254, ruling QAEO = A); a caller with it reclaims as before. Only the
 * gate's typed denial is turned into that refusal; any other error is thrown as it came.
 */
export async function requireMemoryAddressReclaim(ctx: OrgActionCaller, orgId: string): Promise<void> {
  try {
    await requireOrgAction(ctx, orgId, 'memory.create');
  } catch (err) {
    if (err instanceof GraphQLError && err.extensions?.code === AUTHORIZATION_DENIED_CODE) throw memoryNameUnavailable();
    throw err;
  }
}
