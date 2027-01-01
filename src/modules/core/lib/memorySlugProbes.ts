/**
 * Which memory addresses are taken: the lookups a derived memory address is minted against (#6153).
 *
 * They read `memories` and `urn_aliases`, both `core`'s tables, and were in `platform/lib/derivedSlugProbes.ts` beside
 * the same lookups for Agents and Apps until #6153 (the owner's "yes", turn 197 of the design discussion: which memory
 * addresses are taken is `core`'s own business). The Agent and App lookups stay in `platform`, and use
 * {@link aliasForwardedAmong} for the alias half. The queries are the ones made before the move, in the same order
 * (`src/composition/test/memorySlugProbe6153.test.ts` holds them to a recording made before it).
 *
 * #5300 item 2: one indexed query per batch of exact candidates (see `derivedSlug.ts`, DERIVED_SLUG_PROBE_BATCH). A
 * lookup counts every row that holds a candidate, live or soft-deleted, so a derived slug never takes a deleted
 * holder's address (the #5203 gate's choice for these doors, section 3; `createMemoryInApp` personal/private follows
 * hrn:node:hadronmemory.com:specs:cor:dmo:060:20 R6 instead and does not come through here).
 *
 * #5609 (Holger, 2026-11-30, D-2026-11-30-R9 arm A, hrn:node:hadronmemory.com:specs:cor:urn:030:01 rule 2): a derived
 * slug also skips an address the URN alias map still forwards. A slug the caller supplies does not come through here
 * and may still reuse such an address.
 */
import type { Prisma, UrnAliasEntityType } from '../../../generated/prisma/index.js';
import type { TakenAmong } from './derivedSlug.js';
import { normalizeUrnForLookup } from '../../../shared/lib/urn.js';

type AliasDb = Pick<Prisma.TransactionClient, 'urnAlias'>;
type MemoryProbeDb = Pick<Prisma.TransactionClient, 'memory' | 'urnAlias'>;

/**
 * #5609: the URNs among `urns` that an alias row of `entityType` still forwards. An alias forwards only while its
 * entity row exists and passes the door's own holder predicate, which `existing` answers for the alias rows' entity
 * ids (the rows that hold: any row for a memory or an Agent, live or soft-deleted, as the direct probe counts them; the
 * active index for an App). An alias to a hard-deleted row forwards nowhere and holds nothing (the #5183 precedent,
 * findUrnBlockers in resolvers.mutation.appMemory.ts). Two queries per call: the alias rows, then `existing`; none when
 * `urns` is empty, and only the first when no alias matches. Returns the URNs exactly as given, so a caller maps them
 * back through its own candidate map.
 */
export async function aliasForwardedAmong(
  db: AliasDb,
  entityType: UrnAliasEntityType,
  urns: string[],
  existing: (where: { id: { in: string[] } }) => Promise<Array<{ id: string }>>,
): Promise<string[]> {
  if (urns.length === 0) return [];
  const byLookup = new Map(urns.map((u) => [normalizeUrnForLookup(u), u]));
  const aliases = await db.urnAlias.findMany({
    where: { entityType, urn: { in: [...byLookup.keys()] } },
    select: { urn: true, entityId: true },
  });
  if (aliases.length === 0) return [];
  const ids = [...new Set(aliases.map((a) => a.entityId))];
  const present = new Set((await existing({ id: { in: ids } })).map((r) => r.id));
  const out: string[] = [];
  for (const a of aliases) {
    const urn = byLookup.get(a.urn);
    if (urn !== undefined && present.has(a.entityId)) out.push(urn);
  }
  return out;
}

/** The URNs among `urns` that a MEMORY alias still forwards to a memory row that exists, live or soft-deleted. */
export function memoryAliasedAmong(db: MemoryProbeDb, urns: string[]): Promise<string[]> {
  return aliasForwardedAmong(db, 'MEMORY', urns, (where) => db.memory.findMany({ where, select: { id: true } }));
}

/**
 * The candidates whose `<root>:<candidate><suffix>` some memory holds as its `urn` or its `legacyUrn`, or that a MEMORY
 * alias still forwards (#5609).
 */
export function memoryTakenAmong(db: MemoryProbeDb, root: string, suffix = ''): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}${suffix}`, c]));
    const urns = [...byUrn.keys()];
    const rows = await db.memory.findMany({
      where: { OR: [{ urn: { in: urns } }, { legacyUrn: { in: urns } }] },
      select: { urn: true, legacyUrn: true },
    });
    const taken: string[] = [];
    for (const r of rows) {
      for (const urn of [r.urn, r.legacyUrn]) {
        const c = urn ? byUrn.get(urn) : undefined;
        if (c !== undefined) taken.push(c);
      }
    }
    for (const urn of await memoryAliasedAmong(db, urns)) taken.push(byUrn.get(urn)!);
    return taken;
  };
}
