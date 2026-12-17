/**
 * The format of a host's id (hadron-server#6884, slice 20 of #6153: moved down from
 * `team/lib/hostOperations/types.ts`, which re-exports it).
 *
 * A format belongs to the lowest module that reads it: `platform` checks it when a person grants an App key the
 * scope `host:operate`, before any host exists; `team` checks it when a host registers.
 */

/** A host's id within its App (cor:agt:070:04): the one its key's host:operate scope names. */
export const HOST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
