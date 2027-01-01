/**
 * What `core` asks before it stores a memory's Git fields, answered by this integration (#6153; `core/needs.ts`,
 * "Which Git source and branches a memory may be given").
 *
 * The rules are this folder's: `gitSource.ts` (a `source` is a GitHub repository address, #561) and `gitRef.ts` (a
 * branch name `git` cannot read as an option, #1146). This file only says them in the slot's form: null, or the first
 * refusal, `source` before `readBranch` before `writeBranch`, with the same words the two checks throw. A key left out
 * is not judged; the two checks admit `null` and `undefined` themselves.
 */
import type { MemoryGitFieldRefusal, MemoryGitFields } from '../../../modules/core/needs.js';
import { GitSourceError, validateMemorySource } from './gitSource.js';
import { GitRefError, validateGitBranch } from './gitRef.js';

/** The filler of `core`'s slot `memoryGitFields`. Reads nothing; a fault that is not a refusal is thrown on. */
export function gitHubMemoryGitFields(fields: MemoryGitFields): MemoryGitFieldRefusal | null {
  try { validateMemorySource(fields.source); } catch (e) {
    if (e instanceof GitSourceError) return { field: 'source', message: e.message };
    throw e;
  }
  for (const field of ['readBranch', 'writeBranch'] as const) {
    try { validateGitBranch(fields[field], field); } catch (e) {
      if (e instanceof GitRefError) return { field, message: e.message };
      throw e;
    }
  }
  return null;
}
