/**
 * A memory's Git fields at `core`'s doors: the ask (#6153).
 *
 * `source`, `readBranch` and `writeBranch` are columns of `core`'s memory row, written by `createMemory` and
 * `updateMemory`. What a valid value is belongs to the integration that uses them, so the doors ask `core`'s required
 * slot `memoryGitFields` (`../needs.ts`, "Which Git source and branches a memory may be given", where the filler's
 * contract is). `tools/gh` fills it. This file turns the slot's answer into the doors' typed refusal, whose codes are
 * `core`'s own.
 */
import { GraphQLError } from 'graphql';
import { coreNeeds, type MemoryGitFieldRefusal, type MemoryGitFields } from '../needs.js';

/** The refusal's code, by the field refused. A client branches on it instead of matching the words. */
const CODE_OF: Record<MemoryGitFieldRefusal['field'], string> = {
  source: 'INVALID_MEMORY_SOURCE',
  readBranch: 'INVALID_GIT_BRANCH',
  writeBranch: 'INVALID_GIT_BRANCH',
};

/**
 * Refuse, with the door's typed error, a value the integration will not have stored. A key left out is not judged.
 *
 * @throws `INVALID_MEMORY_SOURCE` or `INVALID_GIT_BRANCH`, with the integration's words; `NeedsUnfilledError` when
 *   the composition filled nothing (the slot is required: no answer is never "any value may be stored").
 */
export function assertMemoryGitFieldsMayBeStored(fields: MemoryGitFields): void {
  const refusal = coreNeeds.use('memoryGitFields')(fields);
  if (refusal) throw new GraphQLError(refusal.message, { extensions: { code: CODE_OF[refusal.field] } });
}
