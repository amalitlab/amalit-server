/**
 * resolveAppRef — convert an entity-reference string to a
 * definite app ID. See `memoryRef.ts` for the convention.
 *
 * Apps are URN-primary in practice; ID-acceptance exists for
 * uniformity with the convention.
 */

import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { isId as isIdFunc } from '../../../../shared/lib/entityRef/shape.js';
import { parseUrnInput, assertFullyQualifiedUrn, normalizeUrnForLookup, UrnNotQualifiedError } from '../../../../shared/lib/urn.js';
import { AmbiguousLegacyUrnError, AppNotFoundError } from '../../../../shared/lib/entityRef/errors.js';
import { refHasUnstorableChars } from '../../../../shared/lib/entityRef/refNamesNothing.js';
import { resolveLegacyAlias } from '../../../../shared/lib/entityRef/legacyAlias.js';
import { findLiveUrnAliasTargets, dedupeById } from '../../../core/lib/urnAlias.js';

export async function resolveAppRef(
  db: Pick<PrismaClient, 'app' | 'urnAlias'>,
  ref: string,
  options?: { includeDeleted?: boolean; scope?: Prisma.AppWhereInput },
): Promise<{ id: string }> {
  // #2975 §10 / Baylor P2 on #4948: the urn grammar admits a NUL or a lone UTF-16 surrogate no
  // stored URN can contain, and Postgres rejects it as a query parameter — a DRIVER fault, not a
  // miss, so a narrowed fold catch lets it surface as an internal error where the old bare catch
  // swallowed it. Reject it BEFORE the lookup: it names nothing, and every door's fold (or KEEP
  // door's typed boundary contract) answers it exactly like any other malformed ref.
  if (refHasUnstorableChars(ref)) throw new UrnNotQualifiedError(ref, undefined, 'app');
  const isId = isIdFunc(ref);
  if (!isId) {
    // Non-ID inputs MUST be fully-qualified URNs (spec 022).
    assertFullyQualifiedUrn(ref, 'app');
  }
  // Spec 021 FR-027 removed `App.urn`'s @unique constraint in favor of a
  // partial unique index restricted to `uninstalled_at IS NULL`, so the URN
  // path already uses `findFirst` with the active-row filter. Use `findFirst`
  // for the ID path too so the soft-delete exclusion lives in the query for both
  // (the `{ id }` selector is still unique-backed). Normalization (prefix strip
  // + `::`→`:`) is a no-op on an ID, so it runs only on the URN path. Excluded
  // by default; `{ includeDeleted: true }` opts in (matches memoryRef).
  const deletedFilter = options?.includeDeleted ? {} : { deletedAt: null as null };
  // Reference resolution can narrow an already-authorized set without ever
  // reading an App outside it. Preserve the default resolver unchanged.
  const scoped = (where: Prisma.AppWhereInput): Prisma.AppWhereInput =>
    options?.scope ? { AND: [where, options.scope] } : where;
  const lookupUrn = isId ? null : normalizeUrnForLookup(parseUrnInput(ref).value);
  const app =
    lookupUrn === null
      ? await db.app.findFirst({
          where: scoped({ id: ref, ...deletedFilter }),
          select: { id: true },
        })
      : await db.app.findFirst({
          where: scoped({ urn: lookupUrn, uninstalledAt: null, ...deletedFilter }),
          select: { id: true },
        });
  if (app) {
    return { id: app.id };
  }
  // Alias fallback: the #697 `legacy_urn` column AND the #1079 rename map, read
  // together and deduplicated. Both keep App's active-row liveness
  // (`uninstalled_at IS NULL`), so an alias never reaches an uninstalled App.
  //
  // #1079 is what makes a renamed App's PUBLISHED worker URNs keep resolving:
  // `hrn:worker:<root>:<app-slug>:<slug>` is resolved by looking up
  // `hrn:app:<root>:<app-slug>` here first, so healing the App ref heals every
  // worker URN beneath it without workerRef knowing anything about renames.
  if (lookupUrn !== null) {
    const live = (ids: string[]) =>
      db.app.findMany({
        where: scoped({ id: { in: ids }, uninstalledAt: null, ...deletedFilter }),
        select: { id: true },
      });
    const [legacyRows, aliasRows] = await Promise.all([
      // #8369 (cor:urn:030:02): every live claimant, not the first two, so a door can judge whether the caller may use ANY of
      // them: a fold that saw two unusable claimants and missed a usable third would conceal where the rule says ambiguous.
      db.app.findMany({
        where: scoped({ legacyUrn: lookupUrn, uninstalledAt: null, ...deletedFilter }),
        select: { id: true },
        orderBy: { id: 'asc' },
      }),
      options?.scope
        ? (async () => {
            // Constrain alias-map reads too: foreign history must not affect
            // paging, ambiguity, or the alias walk's corruption guard.
            const eligible = await db.app.findMany({
              where: scoped({ uninstalledAt: null, ...deletedFilter }),
              select: { id: true },
            });
            if (!eligible.length) return [];
            const aliases = await db.urnAlias.findMany({
              where: { urn: lookupUrn, entityType: 'APP', entityId: { in: eligible.map(row => row.id) } },
              select: { entityId: true },
            });
            return aliases.map(row => ({ id: row.entityId }));
          })()
        : findLiveUrnAliasTargets(db, 'APP', lookupUrn, live, { all: true }),
    ]);
    // Deduplicate before the ambiguity check — the migration backfilled the map
    // FROM `legacy_urn`, so the two sources overlap by construction and a bare
    // concat would refuse a URN that resolves to exactly one App.
    const claimants = dedupeById(legacyRows, aliasRows);
    try {
      const aliased = resolveLegacyAlias(ref, claimants);
      if (aliased) return aliased;
    } catch (e) {
      if (e instanceof AmbiguousLegacyUrnError) e.candidateAppIds = claimants.map((c) => c.id);
      throw e;
    }
  }
  throw new AppNotFoundError(ref);
}

/**
 * #8369 (cor:urn:030:02, ruling 0221; QAAL A): whether `error` is an App-reference ambiguity none of whose live claimants the
 * caller may use at the door (`mayUseAppId` MUST be the predicate that door applies to one resolved App). True means the
 * door answers as for a missing App; false means the ambiguity refusal stands, unchanged: same code, same message, no
 * claimant id and no count, and never a silent resolve to the one claimant the caller may use. Claimants are counted after
 * liveness and before the caller's access, so an unusable one cannot be filtered out to make a single match. Any other
 * error is not this question: it returns false.
 */
export async function isConcealedAppRefAmbiguity(
  error: unknown,
  mayUseAppId: (appId: string) => Promise<boolean>,
): Promise<boolean> {
  if (!(error instanceof AmbiguousLegacyUrnError) || !error.candidateAppIds) return false;
  for (const appId of error.candidateAppIds) {
    if (await mayUseAppId(appId)) return false;
  }
  return true;
}
