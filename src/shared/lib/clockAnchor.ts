/**
 * The monotonic half of a clock sample (#2022, cor:agt:090:05): `performance.now()`, taken where the sample's `now` is
 * taken, so a decider that runs after lock waits can advance `now` by the time that passed (`afterWaits`, below).
 *
 * It sits in `shared` because it belongs to no module: `proj`'s two job ticks take one per pass and hand it to the
 * steps that decide on stop signals, and `team`'s stop-signal code takes its own (amalit-server#6887, slice 23 of
 * #6864, moved it here from `state.ts`, which re-exports it unchanged; amalit-server#6889, slice 25, moved
 * `afterWaits` the same way).
 */
export const anchorNow = (): number => performance.now();

/**
 * The deciding moment after a transaction's lock waits (Xan #2166 LOCAL-1): `now` advanced by the monotonic time
 * elapsed since `anchor`, where `anchor` is the `performance.now()` sampled TOGETHER with `now` (Xan's delta: pairing an
 * old pass `now` with a later function-entry anchor lost the pass's earlier latency). So a pass hands its decider both
 * halves of one sample, `anchorNow()`; a caller that samples `now` itself passes no anchor and gets one taken at entry,
 * next to that sample. A signal whose until passed in the meantime is ended for the decider, and one set is seen. `now`
 * stays the clock seam, so an injected `now` keeps its meaning (the #2102 `freshAfterWait` pattern, acknowledge.ts).
 */
export function afterWaits(now: Date, anchor: number): Date {
  return new Date(now.getTime() + Math.max(0, performance.now() - anchor));
}
