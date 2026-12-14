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

type LockTx = Pick<Prisma.TransactionClient, '$executeRaw'>;

function orderedAnchors(anchors: readonly AuthorityAnchor[]): AuthorityAnchor[] {
  const unique = new Map<string, AuthorityAnchor>();
  for (const anchor of anchors) {
    if (!anchor.id) throw new Error('Authority anchor id is required');
    unique.set(`${anchor.kind}:${anchor.id}`, anchor);
  }
  return [...unique.values()].sort((a, b) =>
    a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

/**
 * The advisory-lock key scheme of an anchor: `pg_advisory_xact_lock(hashtext(authorityAnchorDomain(kind)), hashtext(id))`, shared or
 * exclusive. Exported so a test that stands in for a door on its own connection takes exactly the key the code takes (#4874).
 */
export function authorityAnchorDomain(kind: AuthorityAnchor['kind']): string {
  return `authorization:${kind}`;
}

async function lockAnchor(tx: LockTx, anchor: AuthorityAnchor, mode: 'shared' | 'exclusive'): Promise<void> {
  const domain = authorityAnchorDomain(anchor.kind);
  if (mode === 'shared') {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${domain}), hashtext(${anchor.id}))`;
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${domain}), hashtext(${anchor.id}))`;
  }
}

/** Acquire every anchor in one order so multi-anchor operations cannot cycle. */
export async function lockAuthorityAnchors(
  tx: LockTx,
  anchors: readonly AuthorityAnchor[],
  mode: 'shared' | 'exclusive',
): Promise<void> {
  for (const anchor of orderedAnchors(anchors)) await lockAnchor(tx, anchor, mode);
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
  const exclusiveKeys = new Set(exclusive.map((a) => `${a.kind}:${a.id}`));
  for (const anchor of orderedAnchors([...shared, ...exclusive])) {
    await lockAnchor(tx, anchor, exclusiveKeys.has(`${anchor.kind}:${anchor.id}`) ? 'exclusive' : 'shared');
  }
}
