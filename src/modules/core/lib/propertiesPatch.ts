/**
 * How a patch lands on a node's `properties` (#742, #1227, #1291; the merge is `core`'s since #6153).
 *
 * `updateNodeProperties` merges one level: a patch key replaces the stored value whole. That is right for a flat bag.
 * A key whose value is NESTED by the contract of the feature that owns it is the exception: a client that writes one
 * member of it would replace the whole value and silently delete every sibling member. So for such a key an OBJECT
 * patch is applied as a JSON Merge Patch (RFC 7396): objects merge member by member, `null` DELETES a member, anything
 * else (scalars, arrays) replaces.
 *
 * Which keys those are is not `core`'s to know: each belongs to a feature above it. `core` owns the merge and asks
 * through its slot `mergedPropertyKeys` (`../needs.ts`); with nothing filling the slot no key merges that way and
 * every key is replaced whole.
 *
 * Why the server and not the client: the merge runs under the per-node advisory lock the write door already takes, so
 * two clients patching DIFFERENT members at once both land. A client read-modify-write of the key would lose one of
 * them (the #746 race, one level down).
 */
import { coreNeeds } from '../needs.js';

type JsonObject = Record<string, unknown>;

function isPlainObject(v: unknown): v is JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const own = (o: JsonObject, key: string): unknown => (Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);

/** Sets `key` as an own DATA property, so a key literally named `__proto__` never reaches the inherited setter. */
function setOwn(o: JsonObject, key: string, value: unknown): void {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * RFC 7396 MergePatch(target, patch). Pure: neither argument is mutated.
 *
 * A non-object patch replaces the target (arrays included — RFC 7396 has no
 * array merge). An object patch applies onto the target, or onto `{}` when the
 * target is not an object; a `null` member deletes that key, and a key it
 * deletes that was never there is a no-op.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const result: JsonObject = isPlainObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete result[key];
    } else {
      // Read OWN, write as an own DATA property — never `result[key] = …`.
      // A key literally named `__proto__` is ordinary data here (JSON.parse
      // makes it an own key), but bracket assignment of a NEW `__proto__` key
      // invokes the inherited setter: the member vanishes from the serialized
      // result and the object's prototype changes (#1278 review, Copilot + Codex).
      setOwn(result, key, mergePatch(own(result, key), value));
    }
  }
  return result;
}

/**
 * The merge of a properties patch: shallow, patch-wins at the top level, except that an OBJECT patch for a key of
 * `mergedKeys` is merge-patched into the stored value of that key (see the module header).
 *
 * A non-object patch for such a key (`null`, a scalar, an array) keeps the top-level semantics and replaces the stored
 * value, so `{exports: null}` still sets `exports: null` exactly as it did before #1227. Only an object gains depth.
 *
 * `existing` that is not an object (no properties yet) takes the patch as-is, with each key of `mergedKeys` still
 * normalized through the merge so a first write cannot store the `null` members that mean "delete".
 */
export function mergePropertiesPatch(existing: unknown, patch: JsonObject, mergedKeys: readonly string[]): JsonObject {
  const base: JsonObject = isPlainObject(existing) ? existing : {};
  const merged: JsonObject = { ...base, ...patch };
  for (const key of mergedKeys) {
    const value = own(patch, key);
    if (isPlainObject(value)) setOwn(merged, key, mergePatch(own(base, key), value));
  }
  return merged;
}

/** The merge of the doors that patch `properties`: {@link mergePropertiesPatch} with the keys the modules above name. */
export function patchProperties(existing: unknown, patch: JsonObject): JsonObject {
  return mergePropertiesPatch(existing, patch, coreNeeds.use('mergedPropertyKeys')());
}
