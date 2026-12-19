/**
 * The monotonic half of a clock sample (#2022, cor:agt:090:05): `performance.now()`, taken where the sample's `now` is
 * taken, so a decider that runs after lock waits can advance `now` by the time that passed (`afterWaits` of
 * `team/lib/stopSignals/state.ts`).
 *
 * It sits in `shared` because it belongs to no module: `proj`'s two job ticks take one per pass and hand it to the
 * steps that decide on stop signals, and `team`'s stop-signal code takes its own (hadron-server#6887, slice 23 of
 * #6864, moved it here from `state.ts`, which re-exports it unchanged).
 */
export const anchorNow = (): number => performance.now();
