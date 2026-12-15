/**
 * #5431 (hrn:node:hadronmemory.com:specs:cor:dmo:060:04) — the deployment's cap on retained node revisions, over each
 * memory's own `maxRevCount`: "the host or the platform also enforces a cap that overwrites the memory's" (Holger,
 * 2026-12-07), and 10 where a deployment sets none (2026-12-08). A memory may ask for fewer.
 *
 * The cap CLAMPS: a higher `maxRevCount` is still accepted and stored, so a memory already above the cap keeps working,
 * and only the pruning (`createNodeRevision`) and `Memory.effectiveMaxRevCount` use the smaller figure. A node over it
 * is trimmed on its next write; nothing sweeps. The pruning exemptions (`revisionsExemptFromPruning`) are unchanged.
 *
 * `PLATFORM_MAX_REV_COUNT`: a plain positive whole number, read per call. Unset or empty is the default; anything else
 * is the default too, with one warn line per process that never echoes the value.
 */
export const PLATFORM_MAX_REV_COUNT_DEFAULT = 10;

let warnedInvalid = false;

export function platformMaxRevCount(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PLATFORM_MAX_REV_COUNT;
  if (raw === undefined || raw === '') return PLATFORM_MAX_REV_COUNT_DEFAULT;
  // The digit check does not bound the value: a long string is Infinity, which would switch the cap off.
  if (/^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw);
  if (!warnedInvalid) {
    warnedInvalid = true;
    console.warn(
      `platform_max_rev_count_env_invalid: PLATFORM_MAX_REV_COUNT must be a positive whole number; using ${PLATFORM_MAX_REV_COUNT_DEFAULT}`,
    );
  }
  return PLATFORM_MAX_REV_COUNT_DEFAULT;
}

/** The pruning threshold for a memory with this `maxRevCount`; exempt revisions are kept beyond it. */
export function effectiveMaxRevCount(maxRevCount: number): number {
  return Math.min(maxRevCount, platformMaxRevCount());
}
