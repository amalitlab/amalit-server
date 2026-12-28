import type { Prisma } from '../../../../generated/prisma/index.js';
import { TransactionRetrySignal } from '../../../../shared/lib/serializableRetry.js';

/**
 * A stable authority domain, rather than a particular grant row. A grant
 * writer holds the anchor shared; every revoker of authority in that domain
 * holds it exclusively until its transaction commits. Collisions in the two
 * hashtext keys can delay an unrelated operation but cannot permit a race.
 */
export interface AuthorityAnchor {
  kind: 'org' | 'memory' | 'app' | 'user' | 'connection' | 'invitation' | 'agent';
  id: string;
}

/** A SERIALIZABLE attempt observed an authority-dependent row set from before an anchor wait. */
export class AuthoritySnapshotStale extends TransactionRetrySignal {
  constructor() {
    super('Authority snapshot is stale; retry the transaction');
    this.name = 'AuthoritySnapshotStale';
  }
}

type LockTx = Pick<Prisma.TransactionClient, '$executeRaw' | '$queryRaw'>;

/** One lock to take: an anchor kind, its id, and, when the kind had several anchors, the resolved second half of its key. */
interface PlannedLock { kind: AuthorityAnchor['kind']; id: string; key2: number | null; exclusive: boolean }

/**
 * The one acquisition order (#1214, #7802 PR 2, plan revision 4 §5.2): kinds in their fixed order (agent, app, connection,
 * invitation, memory, org, user; the seven domain constants differ, so two kinds never share a key), and within one kind the
 * RESOLVED key, `hashtext(id)`, not the id. Two ids can hash alike and so be one lock: an id order could then take the same two
 * keys in opposite orders in two transactions and deadlock. Ids that resolve to one key are taken once, exclusive when any of
 * them is exclusive, so no transaction holds a key shared and then asks for it exclusively. A kind with one anchor needs no
 * resolution, so the common path costs no extra round trip.
 */
async function plannedLocks(tx: LockTx, shared: readonly AuthorityAnchor[], exclusive: readonly AuthorityAnchor[]): Promise<PlannedLock[]> {
  const unique = new Map<string, PlannedLock>();
  for (const [list, isExclusive] of [[shared, false], [exclusive, true]] as const) {
    for (const anchor of list) {
      if (!anchor.id) throw new Error('Authority anchor id is required');
      const k = `${anchor.kind}:${anchor.id}`;
      unique.set(k, { kind: anchor.kind, id: anchor.id, key2: null, exclusive: isExclusive || (unique.get(k)?.exclusive ?? false) });
    }
  }
  const byKind = new Map<AuthorityAnchor['kind'], PlannedLock[]>();
  for (const lock of unique.values()) byKind.set(lock.kind, [...(byKind.get(lock.kind) ?? []), lock]);
  const toResolve = [...byKind.values()].filter((locks) => locks.length > 1).flat().map((l) => l.id);
  const resolved = new Map<string, number>();
  if (toResolve.length > 0) {
    const rows = await tx.$queryRaw<Array<{ id: string; h: number }>>`
      SELECT k.id, hashtext(k.id) AS h FROM jsonb_array_elements_text(${JSON.stringify([...new Set(toResolve)])}::jsonb) AS k(id)`;
    for (const r of rows) resolved.set(r.id, Number(r.h));
  }
  const ordered: PlannedLock[] = [];
  for (const kind of [...byKind.keys()].sort((a, b) => a.localeCompare(b))) {
    const locks = byKind.get(kind)!;
    if (locks.length === 1) { ordered.push(locks[0]); continue; }
    const byKey = new Map<number, PlannedLock>();
    for (const lock of locks) {
      const key2 = resolved.get(lock.id);
      if (key2 === undefined) throw new Error('Authority anchor key was not resolved');
      const prev = byKey.get(key2);
      byKey.set(key2, { ...lock, key2, exclusive: lock.exclusive || (prev?.exclusive ?? false) });
    }
    ordered.push(...[...byKey.values()].sort((a, b) => (a.key2 as number) - (b.key2 as number)));
  }
  return ordered;
}

/**
 * The advisory-lock key scheme of an anchor: `pg_advisory_xact_lock(hashtext(authorityAnchorDomain(kind)), hashtext(id))`, shared or
 * exclusive. Exported so a test that stands in for a door on its own connection takes exactly the key the code takes (#4874).
 */
export function authorityAnchorDomain(kind: AuthorityAnchor['kind']): string {
  return `authorization:${kind}`;
}

async function lockAnchor(tx: LockTx, lock: PlannedLock): Promise<void> {
  const domain = authorityAnchorDomain(lock.kind);
  // A resolved key is locked as resolved; an unresolved one (its kind's only anchor) is hashed in the statement, the same key.
  if (lock.key2 !== null) {
    if (lock.exclusive) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${domain}), ${lock.key2}::int)`;
    else await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${domain}), ${lock.key2}::int)`;
  } else if (lock.exclusive) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${domain}), hashtext(${lock.id}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${domain}), hashtext(${lock.id}))`;
  }
}

/** Acquire every anchor in one order so multi-anchor operations cannot cycle. */
export async function lockAuthorityAnchors(
  tx: LockTx,
  anchors: readonly AuthorityAnchor[],
  mode: 'shared' | 'exclusive',
): Promise<void> {
  const locks = mode === 'exclusive' ? await plannedLocks(tx, [], anchors) : await plannedLocks(tx, anchors, []);
  for (const lock of locks) await lockAnchor(tx, lock);
}

/**
 * #6153: one ordered acquisition with a mode per anchor, for a transaction that revokes on some anchors and depends on
 * others (the signing ceremony's spend: the signer's user anchor exclusive, the authority of the node's memory shared).
 * The union is taken in exactly {@link lockAuthorityAnchors}' order, each anchor once: exclusive when it is listed in
 * `exclusive` (also when it is in `shared` too), shared otherwise. Two separate calls would take the anchors in two
 * runs, and a run that holds a later anchor while it waits for an earlier one can cycle with a revoker that took them
 * in the one order; a shared hold followed by an exclusive ask on the same anchor is an upgrade two transactions can
 * deadlock on.
 */
export async function lockAuthorityAnchorsMixed(
  tx: LockTx,
  shared: readonly AuthorityAnchor[],
  exclusive: readonly AuthorityAnchor[],
): Promise<void> {
  for (const lock of await plannedLocks(tx, shared, exclusive)) await lockAnchor(tx, lock);
}
