/**
 * A worker's handoff notes: where they live and how a session is told from them.
 *
 * #6153, slice 19 (amalit-server#6883): the file moved down to `platform` (`platform/lib/workerHandoff.ts`),
 * unchanged. `platform`'s session end writes the handoff node itself and its worker read reports the continuity
 * status, so the layout is `platform`'s; it imported this file from `team` until then. These names stay for the
 * callers in `team` and for the composition.
 */
export * from '../../platform/lib/workerHandoff.js';
