/**
 * #1227 — how a properties PATCH lands on a node's `properties.exports`.
 *
 * `updateNodeProperties` merges one level: a patch key replaces the stored
 * value whole. That was right for a flat bag, and D12 then made `exports` a
 * NESTED object keyed by host — so a client writing one host's declaration
 * (`{exports: {codexSkill: {...}}}`) replaced the whole `exports` value and
 * silently deleted every sibling host. Each change was correct alone; they did
 * not compose.
 *
 * Ruled (Holger, 2026-09-23): under `exports` ONLY, the patch applies as a
 * JSON Merge Patch (RFC 7396) — objects merge recursively, `null` DELETES,
 * anything else (scalars, arrays) replaces. So:
 *
 *   {exports: {codexSkill: {enable: false}}}   flips one flag, keeps the rest
 *   {exports: {codexSkill: null}}              removes that host
 *
 * Every other top-level key keeps the shallow, patch-wins merge it always had:
 * this is a rule about the one key whose shape is nested by contract, not a
 * change of merge semantics for the whole bag.
 *
 * Since #6153 the merge itself is `core`'s (`core/lib/propertiesPatch.ts`: it
 * runs under the per-node advisory lock of `core`'s write door, so two clients
 * toggling DIFFERENT hosts at once both land). What stays here is the part that
 * is the skill export's own: the NAME of the key. `core` asks for it through its
 * slot `mergedPropertyKeys` (`core/needs.ts`), which the composition fills with
 * {@link skillExportMergedKeys}; a server without this module merges no key
 * member by member.
 */
import { EXPORTS_KEY } from './declaration.js';

const MERGED_KEYS: readonly string[] = Object.freeze([EXPORTS_KEY]);

/** The filler of `core`'s slot `mergedPropertyKeys`: the one key of `properties` whose object patch merges member by member. */
export function skillExportMergedKeys(): readonly string[] {
  return MERGED_KEYS;
}
