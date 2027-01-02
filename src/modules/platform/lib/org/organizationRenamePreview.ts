/**
 * amalit-server#9898: a read-only preview of an organization rename (`organizationRenamePreview`). What the rename would move
 * and write, what is in its way, what it leaves where it is, and what still holds the old address afterwards.
 *
 * - **It writes nothing and delays nobody.** One READ ONLY, REPEATABLE READ transaction (so every count reads one snapshot), every
 *   statement under a timeout, no `FOR UPDATE`, no advisory lock.
 * - **It chooses the rename's rows with the rename's code.** `planOrganizationMemories` (`core`) and
 *   `planOrganizationPlatformUrns` are the functions the rename runs, here with `lock: false`, so the rows and the new
 *   addresses cannot drift apart.
 * - **A name it will not explain.** A new name that is reserved or held by anyone, and a new address another row holds, is
 *   reported as TAKEN (the availability check's word), never as reserved and never whose.
 * - **What still holds the old address is counted from slice C's field list** (#9897, #9898 item 6): `STORED_ADDRESS_FIELDS` is the list the
 *   per-server check script reads, and the preview counts, per field, the organization's own live rows that hold an address under its current root,
 *   and the v3 pins that name one (a v4 pin is not changed by a rename). The counts do not depend on the new name, so they are given for an
 *   invalid or a taken name too; for the current name nothing changes and they are 0. Only the organization's own rows are counted, never another
 *   tenant's. `oldAddressNotCountedReason` stays in the answer for a server that cannot count; it is null when they are counted.
 * - **It is not a guarantee.** The rename checks everything again in its own transaction, and rolls back whole.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { organizationRootProblem } from '../../../auth/lib/org/organizationRenameGate.js';
import { countOrganizationMemoriesLeftUnderHandle, planOrganizationMemories } from '../../../core/lib/ownerRootRename.js';
import { planOrganizationPlatformUrns, type MovingPlatformRow } from './propagateOrgUrnRename.js';
import { STORED_ADDRESS_FIELDS, countStoredAddressesUnderRoot, countV3PinsUnderRoot } from './storedAddressFields.js';

/** Each statement of the preview's transaction gives up after this long, so a large organization cannot hold a connection. */
export const RENAME_PREVIEW_STATEMENT_TIMEOUT_MS = 5000;

export const RENAME_PREVIEW_NOTICE =
  'A preview, not a guarantee: the rename checks everything again in its own transaction and rolls back whole if anything is in the way.';

/**
 * Why the old-address counts (stored fields and pins) would be empty: they are not counted. Null with this reason, never 0: a zero would read as
 * "nothing in the way" to whoever plans a rename window (Xabat's ruling on amalit-server#9898, 2027-01-01). Since #9897's slice C the preview counts them,
 * so the answer carries null here; the value is kept for a reader that still expects it.
 */
export const OLD_ADDRESS_NOT_COUNTED = 'NOT_YET_COUNTED' as const;

export type RenameBlockerReason = 'INVALID' | 'TAKEN';
export type RenameBlockerSubject = 'NAME' | 'ADDRESS';

export interface OrganizationRenamePreview {
  organizationId: string;
  currentUrn: string;
  newUrn: string;
  /** Empty when nothing in the preview stops the rename. */
  blockers: Array<{ reason: RenameBlockerReason; subject: RenameBlockerSubject; count: number }>;
  memories: number;
  agents: number;
  apps: number;
  /** The organization's own alias plus one per memory, Agent and App that moves (each written or refreshed). */
  aliasesWritten: number;
  /** Private memories addressed under their user's handle: the rename leaves them where they are. */
  privateMemoriesLeftUnderHandle: number;
  /** Per stored field, the rows that still hold the old address afterwards. Null: not counted (see `oldAddressNotCountedReason`). */
  storedAddresses: Array<{ table: string; field: string; count: number }> | null;
  /** The pins the rename would change. Null: not counted (see `oldAddressNotCountedReason`). */
  pinsChanged: number | null;
  /** Why `storedAddresses` and `pinsChanged` are null; null when they are counted. */
  oldAddressNotCountedReason: typeof OLD_ADDRESS_NOT_COUNTED | null;
  notice: string;
}

type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

/** How many of the new addresses another row already holds, or more than one moving row would get (each counted once). */
async function takenAddresses(
  tx: Tx,
  memories: MovingPlatformRow[],
  agents: MovingPlatformRow[],
  apps: MovingPlatformRow[],
): Promise<number> {
  const ids = (rows: MovingPlatformRow[]) => rows.map((r) => r.id);
  const urns = (rows: MovingPlatformRow[]) => rows.map((r) => r.newUrn);
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT (
      (SELECT count(*) FROM unnest(${urns(memories)}::text[]) AS x(urn)
        WHERE EXISTS (SELECT 1 FROM memories m WHERE m.urn = x.urn AND NOT (m.id = ANY(${ids(memories)}::text[]))))
      + (SELECT count(*) FROM unnest(${urns(agents)}::text[]) AS x(urn)
        WHERE EXISTS (SELECT 1 FROM agents a WHERE a.urn = x.urn AND NOT (a.id = ANY(${ids(agents)}::text[]))))
      + (SELECT count(*) FROM unnest(${ids(apps)}::text[], ${urns(apps)}::text[]) AS x(id, urn)
        JOIN apps mv ON mv.id = x.id AND mv.uninstalled_at IS NULL
        WHERE EXISTS (SELECT 1 FROM apps ap WHERE ap.urn = x.urn AND ap.uninstalled_at IS NULL
                        AND NOT (ap.id = ANY(${ids(apps)}::text[]))))
    )::int AS n
  `;
  // Two moving rows of one table given the same address (their prefixes had drifted apart): the rename's UPDATE refuses that too.
  const clashes = (rows: MovingPlatformRow[]) => rows.length - new Set(rows.map((r) => r.newUrn)).size;
  return (row?.n ?? 0) + clashes(memories) + clashes(agents) + clashes(apps);
}

export async function previewOrganizationRename(
  db: PrismaClient,
  organizationId: string,
  newUrn: string,
): Promise<OrganizationRenamePreview> {
  return db.$transaction(async (tx) => {
    // First statement of the transaction: nothing after it can write. Then every statement gets a time limit.
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SELECT set_config('statement_timeout', ${`${RENAME_PREVIEW_STATEMENT_TIMEOUT_MS}ms`}, true)`;
    const org = await tx.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { urn: true } });
    const currentUrn = org.urn;
    const empty: OrganizationRenamePreview = {
      organizationId, currentUrn, newUrn, blockers: [], memories: 0, agents: 0, apps: 0, aliasesWritten: 0,
      privateMemoriesLeftUnderHandle: 0,
      // Counted below, from the same field list as the check script (see storedAddressFields.ts).
      storedAddresses: null, pinsChanged: null, oldAddressNotCountedReason: OLD_ADDRESS_NOT_COUNTED, notice: RENAME_PREVIEW_NOTICE,
    };
    // What still holds the old address does not depend on the new name: given for an invalid or a taken name as well. The current name changes no
    // address, so nothing is left holding an old one (every field, 0).
    const counted = async (): Promise<Pick<OrganizationRenamePreview, 'storedAddresses' | 'pinsChanged' | 'oldAddressNotCountedReason'>> => ({
      storedAddresses: await countStoredAddressesUnderRoot(tx, organizationId, currentUrn),
      pinsChanged: await countV3PinsUnderRoot(tx, organizationId, currentUrn),
      oldAddressNotCountedReason: null,
    });
    const unchanged = (): Pick<OrganizationRenamePreview, 'storedAddresses' | 'pinsChanged' | 'oldAddressNotCountedReason'> => ({
      storedAddresses: STORED_ADDRESS_FIELDS.map((f) => ({ table: f.table, field: f.field, count: 0 })), pinsChanged: 0, oldAddressNotCountedReason: null,
    });
    const problem = await organizationRootProblem(tx, currentUrn, newUrn, organizationId);
    // A name that is not valid: nothing can be planned under it, and the answer says only that.
    if (problem === 'invalid') return { ...empty, ...(await counted()), blockers: [{ reason: 'INVALID', subject: 'NAME', count: 1 }] };
    // The current name: the rename changes no address (`updateOrganization` writes the other settings only).
    if (newUrn === currentUrn) return { ...empty, ...unchanged() };

    const { moving: memories } = await planOrganizationMemories(tx, organizationId, currentUrn, newUrn, { lock: false });
    const { agents, apps } = await planOrganizationPlatformUrns(tx, organizationId, currentUrn, newUrn, { lock: false });
    const blockers: OrganizationRenamePreview['blockers'] = [];
    if (problem === 'taken') blockers.push({ reason: 'TAKEN', subject: 'NAME', count: 1 });
    // A name that is taken stops the rename before any address is compared; comparing anyway would tell whether another
    // owner's rows exist under it (a memory or Agent slug the caller cannot read). So the addresses are judged only under a
    // name that is free.
    const taken = problem === 'taken' ? 0 : await takenAddresses(tx, memories, agents, apps);
    if (taken > 0) blockers.push({ reason: 'TAKEN', subject: 'ADDRESS', count: taken });
    return {
      ...empty,
      ...(await counted()),
      blockers,
      memories: memories.length,
      agents: agents.length,
      apps: apps.length,
      aliasesWritten: 1 + memories.length + agents.length + apps.length,
      privateMemoriesLeftUnderHandle: await countOrganizationMemoriesLeftUnderHandle(tx, organizationId, currentUrn, newUrn),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
