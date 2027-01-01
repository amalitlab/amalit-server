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
 * - **It is not a guarantee.** The rename checks everything again in its own transaction, and rolls back whole.
 */
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { organizationRootProblem } from '../../../auth/lib/org/organizationRenameGate.js';
import { countOrganizationMemoriesLeftUnderHandle, planOrganizationMemories } from '../../../core/lib/ownerRootRename.js';
import { anyUrnPrefixes } from '../../../../shared/lib/urnScheme.js';
import { planOrganizationPlatformUrns, type MovingPlatformRow } from './propagateOrgUrnRename.js';

/** Each statement of the preview's transaction gives up after this long, so a large organization cannot hold a connection. */
export const RENAME_PREVIEW_STATEMENT_TIMEOUT_MS = 5000;

export const RENAME_PREVIEW_NOTICE =
  'A preview, not a guarantee: the rename checks everything again in its own transaction and rolls back whole if anything is in the way.';

/**
 * The stored fields that hold a node address and that an organization rename does not rewrite (#9897's list, the fields of
 * its item 1). They keep the old address and resolve through the alias. Text in pages is not counted.
 */
export const STORED_ADDRESS_FIELDS = [
  ['agent_schedules', 'entry_node_urn'],
  ['agent_webhooks', 'entry_node_urn'],
  ['webfetch_poll_bindings', 'entry_node_urn'],
  ['trigger_detachments', 'entry_node_urn'],
  ['app_runs', 'entry_node_urn'],
  ['app_runs', 'cur_node_urn'],
  ['agents', 'boot_prompt_urn'],
  ['app_agents', 'boot_prompt_urn'],
  ['app_agent_customizations', 'boot_prompt_urn'],
  ['workers', 'boot_prompt_urn'],
] as const;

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
  storedAddresses: Array<{ table: string; field: string; count: number }>;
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

/** Per stored field, the rows whose address is rooted at `root`: `<scheme>:node:<root>:…` or the bare `<root>:…`. */
async function storedAddressCounts(tx: Tx, root: string): Promise<OrganizationRenamePreview['storedAddresses']> {
  const prefixes = [...anyUrnPrefixes('node').map((p) => `${p.toLowerCase()}${root}:`), `${root}:`];
  const out: OrganizationRenamePreview['storedAddresses'] = [];
  for (const [table, field] of STORED_ADDRESS_FIELDS) {
    // Table and column come from the closed list above, never from input, so naming them raw is safe.
    const column = Prisma.raw(`t."${field}"`);
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM ${Prisma.raw(`"${table}"`)} t
      WHERE ${column} IS NOT NULL
        AND EXISTS (SELECT 1 FROM unnest(${prefixes}::text[]) AS p(prefix) WHERE starts_with(lower(${column}), p.prefix))
    `;
    out.push({ table, field, count: row?.n ?? 0 });
  }
  return out;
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
      privateMemoriesLeftUnderHandle: 0, storedAddresses: [], notice: RENAME_PREVIEW_NOTICE,
    };
    const problem = await organizationRootProblem(tx, currentUrn, newUrn);
    // A name that is not valid: nothing can be planned under it, and the answer says only that.
    if (problem === 'invalid') return { ...empty, blockers: [{ reason: 'INVALID', subject: 'NAME', count: 1 }] };
    // The current name: the rename changes no address (`updateOrganization` writes the other settings only).
    if (newUrn === currentUrn) return empty;

    const { moving: memories } = await planOrganizationMemories(tx, organizationId, currentUrn, newUrn, { lock: false });
    const { agents, apps } = await planOrganizationPlatformUrns(tx, organizationId, currentUrn, newUrn, { lock: false });
    const blockers: OrganizationRenamePreview['blockers'] = [];
    if (problem === 'taken') blockers.push({ reason: 'TAKEN', subject: 'NAME', count: 1 });
    const taken = await takenAddresses(tx, memories, agents, apps);
    if (taken > 0) blockers.push({ reason: 'TAKEN', subject: 'ADDRESS', count: taken });
    return {
      ...empty,
      blockers,
      memories: memories.length,
      agents: agents.length,
      apps: apps.length,
      aliasesWritten: 1 + memories.length + agents.length + apps.length,
      privateMemoriesLeftUnderHandle: await countOrganizationMemoriesLeftUnderHandle(tx, organizationId, currentUrn, newUrn),
      storedAddresses: await storedAddressCounts(tx, currentUrn.toLowerCase()),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
