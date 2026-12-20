/**
 * #5815 (cor:agt:070:07: "every call counts as a use: reads included, and calls the platform refuses"): the use record of the
 * signing doors (`resolvers.signing.ts`, `resolvers.grantSigning.ts`). One row per call, from the context's OUTER client (never
 * a transaction of the call), after the call returns or is refused: a WRITE door records `signing` (admitted: no count;
 * refused: the door's own code), a READ door records `read` with the rows it answered (an absent answer is 0). A key that
 * never held `host:operate` records nothing (`recordedKeyCall`, `team`'s filler of `core`'s slot `recordedCall`), and a person or any other caller is not recorded at all.
 *
 * A FIELD of a signing object (`signatureStatus`, `signingRequests`, `nodeUrn`, `signature`) is part of the operation that
 * selected it, not a call of its own: it runs outside its parent's async context, so `recordedKeyCall`'s nested
 * suppression cannot see it, and recording it per parent would write one row per parent per field (a 50-node page selecting
 * `signatureStatus` would write 50). So an operation (the request context) records AT MOST ONE row for its signing fields,
 * and none when a signing door of the same operation recorded the call, WHATEVER ORDER they ran in (#6147). A field cannot
 * know whether a door is still to come, so a field records nothing when it runs: it parks its outcome on the operation, a door
 * entering at any time drops it (the door's own counted row stands for the operation), and the operation's end
 * ({@link settleSigningFieldUse}, from `signingFieldUsePlugin` at `willSendResponse`) writes what is still parked. That row
 * stands for the OPERATION, so it carries NO count (a field's own row count is one parent's, not the operation's, and which
 * field runs first is not stable). A nested
 * read is not a use of its own (hadron-server#5989, QCM: one call is one use), so this is the rule, one row per operation,
 * and the task family's `AgentTask.clonedFrom` follows it too ({@link operationFieldReadCall}). It assumes one context object per operation (the server builds a fresh one per request): a context
 * shared by several operations (an HTTP batch) records the first of them only.
 */
import { GraphQLError } from 'graphql';
import { Prisma, type PrismaClient } from '../../../../../generated/prisma/index.js';
import { appKeyCaller } from '../../../../auth/lib/auth/appKeyCaller.js';
import { hostKeyDoorRecorded, inHostKeyUseOperation } from '../../../../../shared/lib/requestHostKeyUse.js';
import { countListOrOne, recordedCallByKey } from '../../../lib/keyCallUse.js';
import type { Context } from './resolvers.helpers.js';

/** The operations (request contexts) a signing DOOR has ENTERED (set before the door records, whatever it answers): no field row is written for them. */
const doorInOperation = new WeakSet<object>();

/** What the signing fields of one operation parked: the first field's outcome, written once at the operation's end unless a door dropped it. */
type ParkedFieldUse = { key: { appKeyId: string; appId: string }; db: PrismaClient; failure: unknown; settled: boolean };
/** No field of the operation failed (a thrown value can be anything, so a sentinel, not null). */
const NO_FAILURE = Symbol('no-failure');
const parkedFieldUse = new WeakMap<object, ParkedFieldUse>();

/** A signing WRITE door: the call is a `signing` use, admitted (count null) or refused (its code). */
export function signingWriteCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  if (!key) return fn();
  doorInOperation.add(ctx);
  return recordedCallByKey(ctx.db as PrismaClient, key, 'signing', fn, () => null);
}

/** A signing READ door (a Query field): the call is a `read` use whose count is the rows it answered. */
export function signingReadCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  if (!key) return fn();
  doorInOperation.add(ctx);
  return recordedCallByKey(ctx.db as PrismaClient, key, 'read', fn, countListOrOne);
}

/**
 * A FIELD read of an object a door returned (a signing field, #6147; `AgentTask.clonedFrom`, #5989): its outcome is parked, once
 * per operation, and written at the operation's end with a null count ({@link settleSigningFieldUse}); never written when a
 * door of the operation recorded, before or after this field ran. A door is a signing door ({@link doorInOperation}) or
 * ANY writer of a host-key use row of the request (`requestHostKeyUse.ts`), so a task door drops a signing field's row and
 * the other way round. It parks even with no GraphQL request around it; a caller that may run outside one checks
 * {@link fieldReadHasOperation} first and records for itself when there is none.
 */
export async function signingFieldReadCall<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  const key = appKeyCaller(ctx);
  if (!key || doorInOperation.has(ctx) || parkedFieldUse.has(ctx)) return fn();
  const parked: ParkedFieldUse = { key, db: ctx.db as PrismaClient, failure: NO_FAILURE, settled: false };
  parkedFieldUse.set(ctx, parked);
  try {
    return await fn();
  } catch (e) {
    parked.failure = e;
    throw e;
  }
}

/** The classes the settlement diagnostic may name. A fixed list: an error's own `name`, `code` or constructor is never read. */
const DIAGNOSTIC_ERROR_CLASSES = [
  ['PrismaClientKnownRequestError', Prisma.PrismaClientKnownRequestError],
  ['PrismaClientUnknownRequestError', Prisma.PrismaClientUnknownRequestError],
  ['PrismaClientValidationError', Prisma.PrismaClientValidationError],
  ['PrismaClientInitializationError', Prisma.PrismaClientInitializationError],
  ['PrismaClientRustPanicError', Prisma.PrismaClientRustPanicError],
  ['TypeError', TypeError],
  ['RangeError', RangeError],
  ['ReferenceError', ReferenceError],
  ['SyntaxError', SyntaxError],
  ['Error', Error],
] as const;

function diagnosticErrorClass(thrown: unknown): string {
  // `instanceof` reads the prototype, which a hostile value (a revoked Proxy) makes throw: the diagnostic must never fail the settlement (#7002).
  try {
    return DIAGNOSTIC_ERROR_CLASSES.find(([, type]) => thrown instanceof type)?.[0] ?? 'NonError';
  } catch {
    return 'NonError';
  }
}

/** The same call under the name the task family uses: a nested field read is part of the operation that selected it (#5989). */
export const operationFieldReadCall = signingFieldReadCall;

/** Is the field running inside a GraphQL request that will settle its parked use at the end? Else the field's caller records for itself. */
export const fieldReadHasOperation = inHostKeyUseOperation;

/**
 * The end of an operation: write the one row its signing fields parked, unless a signing door of the operation recorded.
 * Idempotent per context (a context shared by several operations records the first of them only, as before). The row goes
 * through the same slot as every other use (#6153): a parked refusal is handed to it as the call's own error, so the
 * filler records the code the client saw, and an admitted field is a call that answers null (no count). It never fails the
 * operation. The parked refusal coming back is expected and silent; any other error that escapes the filler is logged as a
 * fixed operation name and an error class only (#6636): no message, stack or value.
 */
export async function settleSigningFieldUse(ctx: object): Promise<void> {
  const parked = parkedFieldUse.get(ctx);
  if (!parked || parked.settled) return;
  parked.settled = true;
  if (doorInOperation.has(ctx)) return;
  // A failed commit check is "not recorded": the extra row is the safe side, and a rejection must not lose the parked row or fail the response.
  const stood = await hostKeyDoorRecorded(parked.db).catch((err) => {
    console.error('[signing-field-use] door check failed, the parked field row is written:', diagnosticErrorClass(err));
    return false;
  });
  if (stood) return;
  const failure = parked.failure;
  try {
    await recordedCallByKey(parked.db, parked.key, 'read', async () => {
      if (failure !== NO_FAILURE) throw failure;
      return null;
    }, () => null);
  } catch (e) {
    if (e !== failure) console.error('[signing-field-use] settlement failed:', diagnosticErrorClass(e));
  }
}

/**
 * Scope rows are revoked, never deleted: the row's existence is the whole answer (same rule as `team`'s
 * `keyEverHeldHostOperate`).
 *
 * THIS IS A COPY, on purpose (#6256, Eden's ruling on Jane's local finding F1): `app_key_scopes` belongs to `platform`
 * and the one definition lives in `team` (`src/modules/team/lib/hostOperations/hostKey.ts`), and `core` can import
 * neither. A later #6153 slice can replace the copy with a slot. Until then the drift pin
 * `src/modules/team/test/hostKeyPredicateAgrees6256.test.ts` fails if the two disagree on a key that never held
 * `host:operate`, one that holds it and one whose grant was revoked. Change both together.
 */
export async function keyEverHeldHostOperate(db: PrismaClient, appKeyId: string): Promise<boolean> {
  const row = await db.appKeyScope.findFirst({ where: { appKeyId, scope: 'host:operate' }, select: { id: true } });
  return row !== null;
}

/**
 * #6256 (cor:agt:070:04 "It asks for no signature", cor:dmo:130:03; Holger, QCN A, 2026-12-08): a HOST KEY may not open a
 * node signing request, nor withdraw one. A host key is an App key that holds or ever held `host:operate`: the same answer
 * the use record gives (`recordHostKeyUseApart` records a key that ever held it, under its latest grant's host), and the
 * rule a revoked grant never reopens (cor:agt:070:04, team chat #11544). A person, a worker session and a key that never
 * held the scope pass. Called by both doors of `signingMutations` (GraphQL and the MCP tools that delegate to them) BEFORE
 * the node or request is looked up, so the answer is the same whatever the id names. Inside `signingWriteCall`, so the
 * refusal is recorded as a `signing` use with its code (cor:agt:070:07). `FORBIDDEN` is Proposed for Holger (QEU), the
 * code cor:dmo:130:03 gives the impersonation refusal; the message names no key, host or node.
 */
export async function refuseHostKeySigningRequest(ctx: Context): Promise<void> {
  const key = appKeyCaller(ctx);
  if (key && (await keyEverHeldHostOperate(ctx.db as PrismaClient, key.appKeyId))) {
    throw new GraphQLError('A host key cannot open or withdraw a signing request.', { extensions: { code: 'FORBIDDEN' } });
  }
}
