import type { AfterCommit } from '../needs.js';

/** One thing left for after the commit, with the name a failure is logged under. */
export interface AfterCommitStep {
  /** What it is, never a token or provider text: `connections`, `organization 1 of 2` (by position), `owned data`. */
  name: string;
  run: AfterCommit;
}

/**
 * #6365 (hrn:node:hadronmemory.com:specs:cor:aut:020:03, cor:int:030:03): start what the fillers left for after a
 * deletion's commit, so that an {@link AfterCommit} is "never failing" by construction and not by comment.
 *
 * Each step runs once, in the order given. A synchronous throw, or a promise that rejects, is logged and the next
 * step still runs: one failed teardown never skips the file purge or the notice, and never turns a deletion that
 * has committed into an error answer. A returned promise is not awaited (the steps are fire-and-forget; the durable
 * intent behind each, where there is one, is the guarantee).
 *
 * The log carries the caller's `label` and the step's name (ids only), and the error's class, never its text: a
 * failed teardown's message can hold a token or the provider's own words.
 *
 * The only consumers of an `AfterCommit` are `deleteUser` and `deleteOrganization` (the callers of
 * `softDeleteOrganizationCore` and of the three slots that return one); both start them here, and
 * `composition/test/accountDeletionAfterCommit6365.test.ts` pins each, and fails when any other file asks for one.
 */
export function runAfterCommit(label: string, steps: readonly AfterCommitStep[]): void {
  for (const step of steps) {
    const failed = (err: unknown): void => {
      // A logger that itself throws must not take the later steps with it.
      try { console.error(`[after-commit] ${label}: ${step.name} failed (${err instanceof Error ? err.name : typeof err})`); } catch { /* nothing left to do */ }
    };
    try {
      const returned = step.run() as unknown;
      if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') {
        (returned as PromiseLike<unknown>).then(undefined, failed);
      }
    } catch (err) {
      failed(err);
    }
  }
}
