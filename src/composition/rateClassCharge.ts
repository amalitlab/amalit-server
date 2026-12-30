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
 * LOG_ONLY: a call over the limit is admitted as before (the one exception follows). A class that cannot read its policy store refuses even in LOG_ONLY (the
 * standing rule for CREDENTIALS, #1793, cor:api:260:02): `admitRate` throws `RATE_LIMITED` for it. A row that is not `charged` does
 * nothing here, no database work.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { admitOperationRate } from '../modules/auth/lib/rateLimit/index.js';
import { transportRateIdentity, type RateIdentity } from '../modules/auth/lib/rateLimit/identity.js';
import { RATE_CLASS_TABLE, rateKey, type RateRow, type RateWhere } from './rateClassTable.js';

type FieldResolver = (...args: unknown[]) => unknown;
type RateTable = ReadonlyMap<string, RateRow>;
/** A test's own table for the tool gate (no tool is `charged` in the real one yet); null restores the real one. */
let toolTableForTests: RateTable | null = null;
export function setToolRateTableForTests(table: RateTable | null): void { toolTableForTests = table; }
/** What a charge reads from a call: the connection, the identity the limiter counts, and the object one request's admissions queue on. */
interface ChargeContext { db: PrismaClient; limiterIdentity?: Readonly<RateIdentity> }

/** Charges one admission of the class the table gives `where`/`name`, when that row is `charged`; otherwise nothing. */
export async function chargeClass(operation: object, ctx: ChargeContext, where: RateWhere, name: string, table: RateTable = RATE_CLASS_TABLE): Promise<void> {
  const row = table.get(rateKey(where, name));
  if (row?.status !== 'charged' || row.fieldClass === null) return;
  await admitOperationRate(operation, ctx.db, row.fieldClass, ctx.limiterIdentity ?? transportRateIdentity(ctx as never), 1, row.countOnly === true);
}

/**
 * The MCP tool gate's charge. The connection's own auth is the identity's source and the object the admissions of one request queue on
 * (as a GraphQL request's context is for its aliases), so a batch of charged tool calls never holds a connection each while it waits.
 */
export function chargeToolClass(auth: { limiterIdentity?: Readonly<RateIdentity> } & object, db: PrismaClient, toolName: string, table: RateTable = toolTableForTests ?? RATE_CLASS_TABLE): Promise<void> {
  return chargeClass(auth, { db, limiterIdentity: auth.limiterIdentity ?? transportRateIdentity(auth as never) }, 'MCP', toolName, table);
}

function charging(where: 'Query' | 'Mutation', name: string, resolve: FieldResolver, table: RateTable): FieldResolver {
  return async function (this: unknown, ...args: unknown[]) {
    const ctx = args[2] as ChargeContext | undefined;
    // The request's own context is shared by the aliases of one operation: it is the object their admissions queue on.
    // A charged field with no context cannot be counted: refuse loudly, never run it uncounted (a closed class fails closed).
    if (!ctx || typeof ctx !== 'object') throw new Error(`rate class charge: ${where}.${name} was called without a request context`);
    await chargeClass(ctx, ctx, where, name, table);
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
