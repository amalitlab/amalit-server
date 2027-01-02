/**
 * amalit-server#9897 (slice C) and #9898 (item 6): the fields that STORE an address, in one list that two readers share: the per-server check
 * script (scripts/db/check-stored-addresses-9897.ts, which lists the stored addresses that do not open) and the organization rename preview (which
 * counts, per field, the rows that still hold the old address afterwards). One list, so the preview counts what the script reads, by construction.
 *
 * A field is a column of one table; `live` is the rows worth reading (a finished run, a cancelled poll binding and a deleted trigger keep the address
 * they had and are not read); `organization` narrows a row to one organization's own (the preview counts only the organization's rows, never another
 * tenant's; the script, run on one server, reads them all); `key` and `label` are the row's keyset expression and its printed id; `nodeId` is the
 * column that also names the node by id, when the row has one.
 *
 * Everything here is a constant written in this file and interpolated as SQL text; the only values that travel as parameters are the organization id
 * and the root. Nothing here writes.
 */
import { Prisma } from '../../../../generated/prisma/index.js';

export interface StoredAddressField {
  table: string;
  /** The column that holds the address. */
  field: string;
  /** SQL over the alias `t`: the keyset key (ordered, unique per row) and the id the script prints. */
  key: string;
  label: string;
  /** SQL over `t`: the rows that are read. */
  live: string;
  /** SQL over `t`, with `$ORG` for the organization id: the row belongs to that organization. */
  organization: (org: Prisma.Sql) => Prisma.Sql;
  /** The column that also names the node by id (`t.<column>`), when the row has one; `null` when the field has none. */
  nodeId: string | null;
}

const ownOrg = (org: Prisma.Sql) => Prisma.sql`t.organization_id = ${org}`;
const viaApp = (org: Prisma.Sql) => Prisma.sql`EXISTS (SELECT 1 FROM apps ap WHERE ap.id = t.app_id AND ap.organization_id = ${org})`;
const ID = { key: 't.id', label: 't.id' } as const;
const PAIR = { key: `t.app_id || chr(1) || t.agent_id`, label: `t.app_id || '/' || t.agent_id` } as const;

export const STORED_ADDRESS_FIELDS: readonly StoredAddressField[] = [
  { table: 'app_runs', field: 'entry_node_urn', ...ID, live: `t.status IN ('PENDING', 'RUNNING')`, organization: ownOrg, nodeId: 'entry_node_id' },
  { table: 'app_runs', field: 'cur_node_urn', ...ID, live: `t.status IN ('PENDING', 'RUNNING')`, organization: ownOrg, nodeId: null },
  { table: 'agent_schedules', field: 'entry_node_urn', ...ID, live: 't.deleted_at IS NULL', organization: ownOrg, nodeId: 'entry_node_id' },
  { table: 'agent_webhooks', field: 'entry_node_urn', ...ID, live: 't.deleted_at IS NULL', organization: ownOrg, nodeId: 'entry_node_id' },
  { table: 'webfetch_poll_bindings', field: 'entry_node_urn', key: 't.job_id', label: 't.job_id', live: 't.cancelled_at IS NULL', organization: ownOrg, nodeId: null },
  { table: 'trigger_detachments', field: 'entry_node_urn', ...ID, live: 'true', organization: ownOrg, nodeId: null },
  { table: 'agents', field: 'boot_prompt_urn', ...ID, live: 't.deleted_at IS NULL', organization: ownOrg, nodeId: 'boot_prompt_node_id' },
  { table: 'app_agents', field: 'boot_prompt_urn', ...PAIR, live: 'true', organization: viaApp, nodeId: 'boot_prompt_node_id' },
  { table: 'app_agent_customizations', field: 'boot_prompt_urn', ...PAIR, live: 'true', organization: viaApp, nodeId: 'boot_prompt_node_id' },
  { table: 'workers', field: 'boot_prompt_urn', ...ID, live: 'true', organization: viaApp, nodeId: 'boot_prompt_node_id' },
];

/**
 * The column's address is under `root`: `<root>:...` (the bare form), or `<scheme>:node:<root>:...` for any scheme, compared case-folded. Plain string
 * comparisons only (no LIKE, no regular expression built from the root), so a root with a dot, an underscore or a percent sign matches only itself.
 * The scheme is a token (a letter, then letters, digits, plus, dot or hyphen), so an address that merely contains `:node:` later does not match.
 */
export function addressUnderRoot(column: Prisma.Sql, root: string): Prisma.Sql {
  const r = root.toLowerCase();
  const prefix = `${r}:`;
  return Prisma.sql`(
    left(lower(${column}), CAST(${prefix.length} AS int)) = ${prefix}
    OR (strpos(lower(${column}), ':node:') > 1
        AND left(lower(${column}), strpos(lower(${column}), ':node:') - 1) ~ '^[a-z][a-z0-9+.-]*$'
        AND substr(lower(${column}), strpos(lower(${column}), ':node:') + 6, CAST(${prefix.length} AS int)) = ${prefix})
  )`;
}

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** Per stored field, the organization's own live rows that hold an address under `root`. Every field is in the answer, with its count (which can be 0). */
export async function countStoredAddressesUnderRoot(db: Reader, organizationId: string, root: string): Promise<Array<{ table: string; field: string; count: number }>> {
  const org = Prisma.sql`${organizationId}`;
  const out: Array<{ table: string; field: string; count: number }> = [];
  for (const f of STORED_ADDRESS_FIELDS) {
    const column = Prisma.raw(`t.${f.field}`);
    const [row] = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM ${Prisma.raw(f.table)} t
      WHERE ${Prisma.raw(f.live)} AND ${column} IS NOT NULL AND ${f.organization(org)} AND ${addressUnderRoot(column, root)}`);
    out.push({ table: f.table, field: f.field, count: row?.n ?? 0 });
  }
  return out;
}

/**
 * The pins the rename would change: the organization's own live schedules and webhooks whose stored pin is v3 (its shape is frozen: it hashes the
 * addresses) and names, as its entry or as any node of its graph, an address under `root`. A v4 pin keys nodes by id and is not changed by a rename
 * (slice A: an include that exists is found through the alias, an absent one stays the text as stored). A pin that is not a pin counts for nothing.
 */
export async function countV3PinsUnderRoot(db: Reader, organizationId: string, root: string): Promise<number> {
  let total = 0;
  for (const table of ['agent_schedules', 'agent_webhooks']) {
    const [row] = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT count(*)::int AS n FROM ${Prisma.raw(table)} t
      WHERE t.deleted_at IS NULL AND t.organization_id = ${organizationId}
        AND jsonb_typeof(t.automation_pin) = 'object' AND t.automation_pin->>'format' = 'hadron-automation-pin-v3'
        AND (${addressUnderRoot(Prisma.sql`(t.automation_pin->>'entry')`, root)}
             OR (jsonb_typeof(t.automation_pin->'nodes') = 'object' AND EXISTS (
                  SELECT 1 FROM jsonb_each(t.automation_pin->'nodes') AS n(id, node)
                  WHERE jsonb_typeof(n.node) = 'object' AND ${addressUnderRoot(Prisma.sql`(n.node->>'urn')`, root)})))`);
    total += row?.n ?? 0;
  }
  return total;
}
