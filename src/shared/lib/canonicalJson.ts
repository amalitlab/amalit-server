/**
 * Compact JSON with object keys in code-unit order at every depth: the one spelling a size and a hash are taken of.
 *
 * #6153: moved down from `proj/lib/agentTasks/properties.ts` (now `platform`'s), which re-exports it, because platform's App properties
 * measure a value the same way (`platform/lib/appProperties.ts`). It is not `canonicalizeTeamJson`
 * (`./canonicalizeTeamJson.ts`, RFC 8785, which refuses what is not JSON and makes the bytes a grant's terms are signed
 * over): the two print differently on purpose and must not be merged.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
