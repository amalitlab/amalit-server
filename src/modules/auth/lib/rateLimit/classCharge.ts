/**
 * #9611: how the two entrances read the closed class table (`classTable.ts`). The GraphQL entrance wraps every root field's
 * resolver once, at composition (`chargeRootResolvers`); the MCP entrance asks once per tool call (`chargeToolCall`). A tool that
 * calls a charged field is charged by the field's resolver alone, never twice: the tool entrance charges only a tool whose own row
 * says `charged-here`. A row that is not `charged-here` is not wrapped at all, so it does no database work.
 *
 * Log-only: a call over the limit gets the same answer as before. The one new refusal is the standing rule for CREDENTIALS
 * (cor:api:260:02): when the limit policy cannot be read the call is refused, in every mode (`admitRate` -> `unknownMode`).
 * One request's several charged fields queue in `admitOperationRate` before they open a transaction, so they never hold one
 * database connection each while they wait for the same principal's counters.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { AuthContext } from '../../middleware/auth.js';
import { admitOperationRate } from './index.js';
import { transportRateIdentity, type RateIdentity } from './identity.js';
import { chargedClassOf, CLASS_TABLE, type ClassRow } from './classTable.js';

/** What both entrances hold when they charge: the database and the identity the entrance created at authentication. */
export type ChargeContext = AuthContext & { db: PrismaClient; limiterIdentity?: Readonly<RateIdentity> };
type RootKind = 'Query' | 'Mutation';
type Table = ReadonlyMap<string, ClassRow>;
type Resolver = (parent: unknown, args: unknown, ctx: ChargeContext, info?: unknown) => unknown;

/** Set on a wrapped resolver: the class it charges. A test reads it to show which root fields of the composed map are charged. */
export const CHARGED_CLASS = Symbol('chargedClass');
const identityOf = (ctx: ChargeContext): Readonly<RateIdentity> => ctx.limiterIdentity ?? transportRateIdentity(ctx);

/** The resolver, charged to the field's class before it runs; the resolver itself when the row charges nothing here. */
export function withClassCharge<F extends Resolver>(kind: RootKind, field: string, resolver: F, table: Table = CLASS_TABLE): F {
  const fieldClass = chargedClassOf(kind, field, table);
  if (!fieldClass) return resolver;
  const charged = (async (parent, args, ctx, info) => {
    await admitOperationRate(ctx, ctx.db, fieldClass, identityOf(ctx));
    return resolver(parent, args, ctx, info);
  }) as F;
  return Object.defineProperty(charged, CHARGED_CLASS, { value: fieldClass });
}

/**
 * Every field of `Query` and `Mutation`, wrapped. A field the table does not list throws (`UnclassifiedOperationError`): at boot,
 * never an unlimited field. Other types are returned as they are.
 */
export function chargeRootResolvers<R extends Record<string, unknown>>(resolvers: R, table: Table = CLASS_TABLE): R {
  const out: Record<string, unknown> = { ...resolvers };
  for (const kind of ['Query', 'Mutation'] as const) {
    const fields = resolvers[kind] as Record<string, unknown> | undefined;
    if (!fields) continue;
    out[kind] = Object.fromEntries(Object.entries(fields).map(([name, fn]) =>
      [name, typeof fn === 'function' ? withClassCharge(kind, name, fn as Resolver, table) : fn]));
  }
  return out as R;
}

/** At tool registration: the class a call of this tool is charged to (undefined: none). Throws for an unlisted tool. */
export function toolChargeClass(toolName: string, table: Table = CLASS_TABLE) {
  return chargedClassOf('Tool', toolName, table);
}

/** One tool call's charge. `call` is any object that lives as long as the call: the queue key of `admitOperationRate`. */
export async function chargeToolCall(
  fieldClass: NonNullable<ReturnType<typeof toolChargeClass>>, call: object, db: PrismaClient, auth: AuthContext & { limiterIdentity?: Readonly<RateIdentity> },
): Promise<void> {
  await admitOperationRate(call, db, fieldClass, auth.limiterIdentity ?? transportRateIdentity(auth));
}
