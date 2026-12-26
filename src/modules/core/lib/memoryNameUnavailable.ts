import { GraphQLError } from 'graphql';

/** The code of {@link memoryNameUnavailable}. */
export const MEMORY_NAME_UNAVAILABLE = 'MEMORY_NAME_UNAVAILABLE';

/**
 * The one refusal for a memory address that a memory already holds (hadron-internal#71): createMemory with a supplied
 * slug, cloneMemory, extractParentNodeToMemory and (QACZ = A) the updateMemory rename, from each door's pre-check and
 * from its write when the holder committed after that read. Every door builds it here, so the answer is byte-equal for every holder (the caller's own,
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
