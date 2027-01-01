/**
 * amalit-server#9611 (class issue 1 of 5 under #1793): the two entrances that read {@link RATE_CLASS_TABLE} and charge a class.
 *
 * - GraphQL: {@link withRootFieldClassCharge} wraps every root Query and Mutation resolver the table marks `charged`, in the one
 *   place every GraphQL endpoint is mounted. Each alias of one request runs the resolver, so each alias is charged. The admission
 *   goes through `admitOperationRate`, which queues the operation's admissions before it opens a transaction, so several charged
 *   fields of one request never hold a database connection each while they wait on one principal.
 * - MCP: {@link chargeToolClass} is called by the tool gate in `createMcpServerInstance` before a handler runs. A tool reaches the raw
 *   resolver map, not this wrapper, so a tool is charged by its own table row, once, never through the field it calls.
 *
 * A call that names many items counts once per item (#9613 and #9614, QAQO = A): `nodeBatch`, `amalit_get_nodes`, `updateNodes`,
 * `amalit_update_nodes` and `applyMemoryConfigTemplateToMemories` count each ref as sent, also ones that do not exist. A call that
 * names no list counts once (a call by memory and location is one, as `approveMemoryNodes`, which takes a `memoryRef` only, is), and so does
 * a call refused for naming too many. A list the table does not name in `ITEMS` is one unit however long it is: the host poller's
 * `acknowledgeWakes`, `acknowledgeDeliveryBatches` and `setHostWorkerTerminals` take a list and count once per call.
 *
 * Terms. A *busy class* (FAN_OUT_READS, WRITES, OTHER_READS) is one counted in memory and written in batches while memory counting runs
 * (else exactly, in the database); CREDENTIALS and OUTBOUND are *closed* classes, counted exactly. A *count-only* row (`countOnly`, every
 * `charged` row, #9611's amendment) is counted as in LOG_ONLY and never refuses over a limit, whatever the class's mode. *Memory class* is
 * the code's name for a busy class (`isRateMemoryClass`).
 *
 * A call over the limit is admitted as before. A closed class that cannot read its policy store refuses all the same (the standing
 * rule for CREDENTIALS, #1793, cor:api:260:02): `admitRate` throws `RATE_LIMITED` for it; a count-only row of a busy class is served, and
 * with no one to count by it is not counted (#9613). A row that is not `charged` does nothing here, no database work.
 *
 * A busy-class row that CAN refuse (not count-only; none exists in today's table) is not served uncounted either: when the policy store is
 * unreachable, or when the call has no request context, the charge throws and the resolver or tool handler does not run (#9744).
 *
 * The table is an option of each entrance (#9673: a test passes its own table, so no production code is a test hook): `withRootFieldClassCharge(resolvers, table)` and the MCP server
 * instance's `rateTable` option. Production passes neither and reads {@link RATE_CLASS_TABLE}; nothing here is a test hook.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { admitOperationRate } from '../modules/auth/lib/rateLimit/index.js';
import { isRateMemoryClass } from '../modules/auth/lib/rateLimit/memoryCounts.js';
import { transportRateIdentity } from '../modules/auth/lib/rateLimit/identity.js';
import type { AuthContext } from '../modules/auth/middleware/auth.js';
import { BATCH_READ_MAX_NODES } from '../modules/core/lib/batchRead.js';
import { BATCH_UPDATE_MAX_NODES } from '../modules/core/lib/batchUpdate.js';
import { BULK_APPLY_MAX_TARGETS } from '../modules/core/api/graphql/schema/resolvers.memoryConfigApply.js';
import { RATE_CLASS_TABLE, rateKey, type RateRow, type RateWhere } from './rateClassTable.js';

type FieldResolver = (...args: unknown[]) => unknown;
export type RateTable = ReadonlyMap<string, RateRow>;
/**
 * What a charge reads from a call: the connection, and the identity the limiter counts (the one the auth middleware set, else one
 * read from the context's own fields, with no address). The object one request's admissions queue on is passed beside it.
 */
type ChargeContext = AuthContext & { db: PrismaClient };

/** Where a call names many items, and the most it may name. */
interface Items { readonly path: readonly string[]; readonly max: number }
const NODE_REFS: Items = { path: ['refs'], max: BATCH_READ_MAX_NODES };
/** The calls that count once per item. */
const ITEMS: ReadonlyMap<string, Items> = new Map([
  [rateKey('Query', 'nodeBatch'), NODE_REFS],
  [rateKey('MCP', 'amalit_get_nodes'), NODE_REFS],
  [rateKey('Mutation', 'updateNodes'), { path: ['input', 'nodes'], max: BATCH_UPDATE_MAX_NODES }],
  [rateKey('MCP', 'amalit_update_nodes'), { path: ['urns'], max: BATCH_UPDATE_MAX_NODES }],
  [rateKey('Mutation', 'applyMemoryConfigTemplateToMemories'), { path: ['memoryRefs'], max: BULK_APPLY_MAX_TARGETS }],
]);

/** The units one call spends: the number of items it names, or one. Over the cap the call is refused, so it counts once. */
function unitsOf(key: string, args: unknown): number {
  const items = ITEMS.get(key);
  if (!items) return 1;
  const named = items.path.reduce<unknown>((value, step) => (value as Record<string, unknown> | null | undefined)?.[step], args);
  return Array.isArray(named) && named.length > 0 && named.length <= items.max ? named.length : 1;
}

/** What a charge reads besides the call's place: the call's arguments (they name the items) and a table other than the real one. Named, so the two cannot be swapped. */
export interface ChargeOptions { args?: unknown; table?: RateTable }

/** Charges one admission of the class the table gives `where`/`name`, when that row is `charged`; otherwise nothing. */
export async function chargeClass(operation: object, ctx: ChargeContext, where: RateWhere, name: string, { args, table = RATE_CLASS_TABLE }: ChargeOptions = {}): Promise<void> {
  const key = rateKey(where, name);
  const row = table.get(key);
  if (row?.status !== 'charged') return;
  // `buildRateClassTable` refuses a charged block with no class; a plain Map passed as the table does not go through it (#9781).
  if (row.fieldClass === null) throw new Error(`rate class charge: ${key} is charged by the table but has no class`);
  const identity = ctx.limiterIdentity ?? transportRateIdentity(ctx);
  // A count-only row of a memory class never refuses and changes no answer: with no person, App or address there is nothing to count,
  // and the call goes on to its own sign-in check. The skip needs both: a row that refuses (not count-only) is never skipped, and
  // CREDENTIALS and OUTBOUND keep the limiter's refusal of a call with no identity, count-only or not.
  if (!identity.principal && !identity.ip && row.countOnly === true && isRateMemoryClass(row.fieldClass)) return;
  await admitOperationRate(operation, ctx.db, row.fieldClass, identity, unitsOf(key, args), row.countOnly === true);
}

/**
 * The MCP tool gate's charge. The connection's own auth is the identity's source and the object its admissions queue on, so a batch
 * of charged tool calls never holds a connection each while it waits. On a session that object is the session's: its `auth` lives
 * across the session's requests (`transportRegistry.ts` refreshes `limiterIdentity` on it per request), so the calls of one session
 * queue together, which costs latency. The identity is read when the charge runs, after the gate's earlier awaits: a request of the
 * same session from another address that refreshes it in between is charged under that address (one count, the right total, the
 * address of the latest request; #9781). A sessionless request builds its own.
 */
export function chargeToolClass(auth: AuthContext, db: PrismaClient, toolName: string, options: ChargeOptions = {}): Promise<void> {
  return chargeClass(auth, { ...auth, db }, 'MCP', toolName, options);
}

function charging(where: 'Query' | 'Mutation', name: string, resolve: FieldResolver, table: RateTable): FieldResolver {
  return async function (this: unknown, ...args: unknown[]) {
    const ctx = args[2] as ChargeContext | undefined;
    // The request's own context is shared by the aliases of one operation: it is the object their admissions queue on.
    if (!ctx || typeof ctx !== 'object') {
      // No internal caller reaches here: the wrapped map is mounted only in the GraphQL endpoint, which always passes its context (#9737).
      // A count-only row of a busy class never refuses, so its call goes on uncounted and the miss is logged; any other row, a
      // closed class (CREDENTIALS, OUTBOUND) count-only or not, cannot be left uncounted, so it throws, loudly (a closed class fails closed).
      const message = `rate class charge: ${where}.${name} was called without a request context`;
      const row = table.get(rateKey(where, name));
      if (row?.countOnly !== true || !row.fieldClass || !isRateMemoryClass(row.fieldClass)) throw new Error(message);
      console.error(message);
      return resolve.apply(this, args);
    }
    await chargeClass(ctx, ctx, where, name, { args: args[1], table });
    return resolve.apply(this, args);
  };
}

/** `resolvers` with every `charged` root field of the table charging its class before it runs; nothing else is wrapped or changed. */
export function withRootFieldClassCharge<R>(resolvers: R, table: RateTable = RATE_CLASS_TABLE): R {
  if (Array.isArray(resolvers)) return resolvers.map((r) => withRootFieldClassCharge(r, table)) as R;
  const map = resolvers as Record<string, unknown>;
  const out: Record<string, unknown> = { ...map };
  for (const type of ['Query', 'Mutation'] as const) {
    const fields = map[type] as Record<string, unknown> | undefined;
    if (!fields) continue;
    out[type] = Object.fromEntries(Object.entries(fields).map(([name, field]) => {
      if (table.get(rateKey(type, name))?.status !== 'charged') return [name, field];
      if (typeof field === 'function') return [name, charging(type, name, field as FieldResolver, table)];
      const resolve = (field as { resolve?: unknown } | null)?.resolve;
      if (typeof resolve === 'function') return [name, { ...(field as object), resolve: charging(type, name, resolve as FieldResolver, table) }];
      throw new Error(`rate class charge: ${type}.${name} is charged by the table but is neither a function nor has a resolve function`);
    }));
  }
  return out as R;
}
