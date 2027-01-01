// #5300 item 2: the derived doors' probes for Agents and Apps, one indexed query per batch of exact candidates (see
// core/lib/derivedSlug.ts, DERIVED_SLUG_PROBE_BATCH). Each counts every row that holds a candidate, live or soft-deleted,
// so a derived slug never takes a deleted holder's address (the #5203 gate's choice for these doors, section 3).
//
// #5609 (Holger, 2026-11-30, D-2026-11-30-R9 arm A, hrn:node:hadronmemory.com:specs:cor:urn:030:01 rule 2): a derived
// slug also skips an address the URN alias map still forwards. Every probe here adds {@link aliasedAmong}. A slug the
// caller supplies does not come through here and may still reuse such an address.
//
// #6153: the lookups of MEMORY addresses (`memoryTakenAmong`, and the alias half for a memory) are `core`'s and live in
// `core/lib/memorySlugProbes.ts`: they read only `core`'s tables. The Agent and App lookups stay here, and take the
// alias half from `core` too (`aliasForwardedAmong`), with their own answer for which Agent or App rows hold.

import type { Prisma } from '../../../generated/prisma/index.js';
import type { TakenAmong } from '../../core/lib/derivedSlug.js';
import { aliasForwardedAmong, memoryAliasedAmong, memoryTakenAmong } from '../../core/lib/memorySlugProbes.js';

type ProbeDb = Pick<Prisma.TransactionClient, 'memory' | 'agent' | 'app' | 'urnAlias'>;
type AliasedEntity = 'MEMORY' | 'AGENT' | 'APP';

/**
 * #5609: the URNs among `urns` that an alias row of `entityType` still forwards (the rule is stated on `core`'s
 * `aliasForwardedAmong`). The holder predicate by kind: any row for a memory or an Agent, live or soft-deleted, as the
 * direct probe counts them; the active index for an App. For all three kinds: the owner-rename reroot
 * (`mergeOwnerNamespacedUrns.ts`) asks each.
 */
export function aliasedAmong(
  db: Pick<ProbeDb, 'urnAlias' | 'memory' | 'agent' | 'app'>,
  entityType: AliasedEntity,
  urns: string[],
): Promise<string[]> {
  if (entityType === 'MEMORY') return memoryAliasedAmong(db, urns);
  return aliasForwardedAmong(db, entityType, urns, (where) => (entityType === 'AGENT'
    ? db.agent.findMany({ where, select: { id: true } })
    : db.app.findMany({ where: { ...where, uninstalledAt: null }, select: { id: true } })));
}

/**
 * The candidates whose `<root>:<candidate>` an Agent holds or an AGENT alias still forwards (#5609), and, when the door
 * provisions the system memory, whose `<root>:<candidate>-system` a memory holds or a MEMORY alias forwards.
 */
export function agentTakenAmong(db: ProbeDb, root: string, opts: { systemMemory: boolean }): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}`, c]));
    const urns = [...byUrn.keys()];
    const rows = await db.agent.findMany({ where: { urn: { in: urns } }, select: { urn: true } });
    const taken = rows.map((r) => byUrn.get(r.urn)).filter((c): c is string => c !== undefined);
    for (const urn of await aliasedAmong(db, 'AGENT', urns)) taken.push(byUrn.get(urn)!);
    if (opts.systemMemory) taken.push(...await memoryTakenAmong(db, root, '-system')(candidates));
    return taken;
  };
}

/**
 * The candidates whose `<root>:<candidate>` an App holds on the active index (`uninstalled_at IS NULL`,
 * apps_urn_active_uniq), or that an APP alias forwards to an App on that index (#5609).
 */
export function appTakenAmong(db: ProbeDb, root: string): TakenAmong {
  return async (candidates) => {
    const byUrn = new Map(candidates.map((c) => [`${root}:${c}`, c]));
    const urns = [...byUrn.keys()];
    const rows = await db.app.findMany({ where: { urn: { in: urns }, uninstalledAt: null }, select: { urn: true } });
    const taken = rows.map((r) => byUrn.get(r.urn)).filter((c): c is string => c !== undefined);
    for (const urn of await aliasedAmong(db, 'APP', urns)) taken.push(byUrn.get(urn)!);
    return taken;
  };
}
