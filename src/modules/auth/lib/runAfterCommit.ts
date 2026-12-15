import type { AfterCommit } from '../needs.js';

/**
 * #6365 (hrn:node:hadronmemory.com:specs:cor:aut:020:03, cor:int:030:03): start what the fillers left for after a
 * deletion's commit, so that an {@link AfterCommit} is "never failing" by construction and not by comment.
 *
 * Each callback runs once, in the order given. A synchronous throw, or a promise that rejects, is logged and the next
 * callback still runs: one failed teardown never skips the file purge or the notice, and never turns a deletion that
 * has committed into an error answer. A returned promise is not awaited (the callbacks are fire-and-forget; the durable
 * intent behind each, where there is one, is the guarantee).
 *
 * The log carries the caller's `label` (ids only) and the callback's position, never the error's text: a failed
 * teardown's message can hold a token or the provider's own words.
 */
export function runAfterCommit(label: string, callbacks: readonly AfterCommit[]): void {
  callbacks.forEach((callback, position) => {
    const failed = (err: unknown): void => {
      console.error(`[after-commit] ${label}: callback ${position + 1} of ${callbacks.length} failed (${err instanceof Error ? err.name : typeof err})`);
    };
    try {
      const returned = callback() as unknown;
      if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') {
        (returned as PromiseLike<unknown>).then(undefined, failed);
      }
    } catch (err) {
      failed(err);
    }
  });
}
