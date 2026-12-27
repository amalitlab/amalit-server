/**
 * #1709 (Task Management T6) — the `host:operate` App-key scope, bound to one
 * host (cor:agt:070:04), and the record of every use of it (cor:agt:070:07).
 *
 * THE HOST'S IDENTITY COMES FROM THE KEY, NEVER FROM THE REQUEST: the host id is
 * the one on the key's live `host:operate` scope row, read from the database at
 * every call (like every scope, src/lib/appKeyScopes/scopes.ts), so a revoked
 * scope or key is refused from its next call. No host surface accepts a host id
 * from its caller.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import { prismaRuntime } from '../../../../shared/integrations/db/prismaRuntime.js';
import { diagnosticErrorClass } from '../../../core/lib/diagnosticErrorClass.js';
import { generateId } from '../../../../shared/lib/id.js';
import { EntityNotFoundError } from '../../../../shared/lib/entityRef/entityNotFound.js';
import { startedRootFields, markHostKeyDoorRecorded, markHostKeyTxRow, holdHostKeyUse, holdsHostKeyUses, takeHeldHostKeyUses, type CommittedUseCounter, type HeldHostKeyUse } from '../../../../shared/lib/requestHostKeyUse.js';

import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';

/** An App key operating as one host of its App. */
export type HostKey = { appKeyId: string; appId: string; hostId: string };

/** What a host key did, for the use record (cor:agt:070:07). #2162: `reset` is a context reset's protocol step. #5799: `wake_ack` is `acknowledgeWakes`. #7866: `call` is an answered root field no door recorded (the central recorder at the request settle; never counted, never refused). #5810: `task_write` is a task write a host key is REFUSED (no key is admitted at those doors), recorded with its refusal code. #5815: `signing` is a call of a signing WRITE door (request or withdraw of a node, grant or selection signature), admitted (no count) or refused (its code). #5817: `app_write` is an App write a host key is REFUSED (`updateApp`, which admits no key), recorded with its refusal code. #5814, #6716: `mcp` is an MCP `tools/call` by a host key (one that holds or ever held `host:operate`; any other key records nothing, and a failed write is logged and the answer stands). Every such call is refused before any tool runs (a malformed one too, #6858), recorded `mcp` with HOST_KEY_MCP_REFUSED, or with INTERNAL_SERVER_ERROR when the scope lookup failed; count always null. Only a call already running when its key was granted `host:operate` is recorded by its own outcome (`recordedMcpToolCall`): an answered call only when no door of its own committed a row, a refused call with its code unless a door committed a refusal. */
export type HostKeyAction = 'register' | 'collect' | 'report' | 'availability' | 'read' | 'session' | 'issue' | 'deliver' | 'stop' | 'reset' | 'terminal' | 'checkpoint' | 'sweep' | 'wake_ack' | 'task_write' | 'signing' | 'app_write' | 'mcp' | 'call';

/**
 * The host this key operates as RIGHT NOW: the host id on its live
 * `host:operate` scope, on an unrevoked key of this App, whose App is
 * installed. Null when it holds none. Callers that must not race a revocation
 * run this inside a transaction holding the App's authority anchor shared; the
 * revokers of a scope, of the key and of the App take it exclusively.
 */
export async function keyHostId(db: Db, key: { appKeyId: string; appId: string }): Promise<string | null> {
  const row = await db.appKeyScope.findFirst({
    where: {
      appKeyId: key.appKeyId,
      scope: 'host:operate',
      revokedAt: null,
      appKey: { revokedAt: null, appId: key.appId, app: { deletedAt: null, uninstalledAt: null } },
    },
    select: { hostId: true },
  });
  return row?.hostId ?? null;
}

/**
 * Has this App key EVER been granted `host:operate`, live or revoked? Such a key is a host key for every refusal that
 * must not reopen when the scope is revoked (cor:agt:070:04): the App-wide host-operations listing (#1919) and every
 * session write (#1934). Revoking the scope never restores what it took away; a key that needs ordinary access is
 * replaced with a new key (Holger's ruling via Vera, team chat #11544). Scope rows are revoked, never deleted, so the
 * row's existence is the whole answer.
 */
export async function keyEverHeldHostOperate(db: Db, appKeyId: string): Promise<boolean> {
  const row = await db.appKeyScope.findFirst({ where: { appKeyId, scope: 'host:operate' }, select: { id: true } });
  return row !== null;
}

/** #6716 (cor:agt:070:04, QMV = A): the typed refusal every MCP tool call by a host key gets. A cross-repo contract. */
export const HOST_KEY_MCP_REFUSED = 'HOST_KEY_MCP_REFUSED';
/** Fixed text: it names no tool, host or key, and says what to do instead. */
export const HOST_KEY_MCP_REFUSED_MESSAGE =
  'This App key holds, or once held, the host:operate scope, and a host key gets no MCP tools. No tool was run. Use a separate App key for MCP.';

/**
 * #6716: a host key's answer at `tools/call`. The SDK answers a handler that throws an error with a numeric `code` as that
 * JSON-RPC error, `data` included (as `McpCallDeadlineError`, #6356), so this reaches the caller as `-32000` with
 * `data.code = HOST_KEY_MCP_REFUSED`, whatever the tool name or its arguments.
 */
export class HostKeyMcpRefusedError extends Error {
  readonly code = -32000;
  readonly data = { code: HOST_KEY_MCP_REFUSED };
  constructor() {
    super(HOST_KEY_MCP_REFUSED_MESSAGE);
    this.name = 'HostKeyMcpRefusedError';
  }
}

/** #6716: the answer when the key's scopes cannot be read. The call is refused, never admitted unchecked. */
export class HostKeyMcpCheckFailedError extends Error {
  readonly code = -32603;
  readonly data = { code: 'INTERNAL_SERVER_ERROR' };
  constructor() {
    super('This App key could not be checked, so the call was refused. No tool was run. Retry later.');
    this.name = 'HostKeyMcpCheckFailedError';
  }
}

/**
 * #7003: what a failed host-key check or record may put in the log: an error class from the fixed list of
 * `diagnosticErrorClass`, and the code of a known Prisma request error when it has the `P` and four digits shape. Never the
 * message, `meta`, stack, `name`, any other property or the error itself (a Prisma error can carry query metadata).
 */
function hostKeyErrorDiagnostic(thrown: unknown): string[] {
  // `instanceof` reads the prototype, which a hostile value (a revoked Proxy) makes throw: a log line must never turn a refusal or a record into a throw (#7002).
  let code: string[] = [];
  try {
    code = thrown instanceof prismaRuntime.PrismaClientKnownRequestError && /^P\d{4}$/.test(thrown.code) ? [thrown.code] : [];
  } catch {
    code = [];
  }
  return [diagnosticErrorClass(thrown), ...code];
}

/**
 * #6716 (cor:agt:070:04, QMV = A; the record is cor:agt:070:07): refuse an MCP tool call by a key that holds or EVER held
 * `host:operate`, before anything else looks at the call. Called once per `tools/call`, in front of every tool (the
 * request handler `server.ts` wraps), so a scope granted while a connection is open refuses its next call, and a revoke
 * never reopens MCP (the key is replaced for ordinary access). Writes the call's one use row itself (action `mcp`, the
 * code, no count), because the call never reaches `recordedMcpToolCall`. A key that never held the scope passes, and
 * nothing is written. A failed lookup refuses the call ({@link HostKeyMcpCheckFailedError}).
 */
export async function refuseHostKeyOnMcp(db: PrismaClient, key: { appKeyId: string; appId: string }): Promise<void> {
  let host: boolean;
  try {
    host = await keyEverHeldHostOperate(db, key.appKeyId);
  } catch (err) {
    console.error('[host-key] the MCP host-key check failed; the call is refused:', ...hostKeyErrorDiagnostic(err));
    await recordHostKeyUseApart(db, key, 'mcp', { refusedCode: 'INTERNAL_SERVER_ERROR' });
    throw new HostKeyMcpCheckFailedError();
  }
  if (!host) return;
  await recordHostKeyUseApart(db, key, 'mcp', { refusedCode: HOST_KEY_MCP_REFUSED });
  throw new HostKeyMcpRefusedError();
}

/**
 * #5814: what the recorders wrote during ONE MCP tool call. `recordedMcpToolCall` opens it; the recorders below mark it, so
 * a tool that delegates to a door that already records (a #5810 wrapper, a `recordingRefusal` door, a wake ack) is not
 * recorded a second time at the dispatch boundary. `separate` rows are writes of their own (they survive a rollback; marked
 * only once written, or when the key is no host key and nothing will ever be written); `inCallTx` rows are written in the
 * call's own transaction and count only if they COMMITTED, which the boundary checks by id. `refusal` in each says the row
 * carries a refusal code.
 */
type McpCallCover = { separate: { admitted: boolean; refusal: boolean }; inCallTx: Array<{ id: string; refusal: boolean }> };
const mcpCallCover = new AsyncLocalStorage<McpCallCover>();

/**
 * Record one use of a host key, in the caller's transaction, so it commits exactly when the use does.
 *
 * #6234 (QEJ A): inside a GraphQL request that holds its uses, the use is HELD for the request's one row instead
 * ({@link settleRequestHostKeyUses}), under this transaction's id: it counts only if the transaction committed, so a
 * rolled-back try or a retry leaves nothing of its own. The row then leaves the change's transaction, the loss QEJ accepts.
 */
export async function recordHostKeyUse(
  tx: Prisma.TransactionClient,
  key: HostKey,
  action: HostKeyAction,
  detail: { operationId?: string; count?: number; refusedCode?: string } = {},
): Promise<void> {
  if (holdsHostKeyUses()) {
    const [{ xid }] = await tx.$queryRaw<[{ xid: string }]>`SELECT pg_current_xact_id()::text AS xid`;
    const use = { appKeyId: key.appKeyId, appId: key.appId, hostId: key.hostId, action, operationId: detail.operationId ?? null, count: detail.count ?? null, refusedCode: detail.refusedCode ?? null, xid };
    if (holdHostKeyUse(use, countCommittedXids)) return;
  }
  const id = generateId();
  mcpCallCover.getStore()?.inCallTx.push({ id, refusal: detail.refusedCode != null });
  await tx.hostKeyUse.create({
    data: {
      id,
      appKeyId: key.appKeyId,
      appId: key.appId,
      hostId: key.hostId,
      action,
      operationId: detail.operationId ?? null,
      count: detail.count ?? null,
      refusedCode: detail.refusedCode ?? null,
    },
  });
  // After the write. It stands for the request only if the transaction COMMITTED (checked by id, from the outer client, at the
  // operation's end), so a failed write or a rollback leaves the field's row as the call's record.
  markHostKeyTxRow(id, countCommittedUses);
}

/** #7045: one count for every use row the request wrote in a transaction of a call (`hostKeyDoorRecorded`). */
const countCommittedUses: CommittedUseCounter = (db, ids) => db.hostKeyUse.count({ where: { id: { in: ids } } });

/** #7045: the same one question for the uses a collecting request holds, which have no row yet: by their transactions. */
const countCommittedXids: CommittedUseCounter = async (db, xids) => (await committedXids(db, xids)).size;

/**
 * #1881 (cor:agt:070:07, Holger #10849) — the host a key is recorded under when its use is not a live host's write: its
 * live `host:operate` scope's host, else the host of its latest grant (revoked). Null for a key never granted the
 * scope, which is not a host key and has no host to record a use under.
 */
export async function hostOfKeyForRecord(db: Db, key: { appKeyId: string; appId: string }): Promise<string | null> {
  const live = await keyHostId(db, key);
  if (live) return live;
  const latest = await db.appKeyScope.findFirst({
    where: { appKeyId: key.appKeyId, scope: 'host:operate' },
    orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }],
    select: { hostId: true },
  });
  return latest?.hostId ?? null;
}

/**
 * #5799: the in-transaction record of a call that may come from ANY App key (a wake door is open to a plain `attention:deliver`
 * key too). Records the use under the key's host (cor:agt:070:07: its live scope's host, else its latest grant's) and writes
 * nothing for a key that never held `host:operate`, which is not a host key. Commits exactly when the call's own answer does.
 */
export async function recordHostKeyUseIfHostKey(
  tx: Prisma.TransactionClient,
  key: { appKeyId: string; appId: string },
  action: HostKeyAction,
  detail: { count?: number } = {},
): Promise<void> {
  const hostId = await hostOfKeyForRecord(tx, key);
  if (hostId) await recordHostKeyUse(tx, { ...key, hostId }, action, detail);
}

/**
 * Record a host key's use in ITS OWN write, apart from any transaction of the call: a read, or a refused call, whose
 * rollback must not erase the record (Holger #10849). Never throws: a failed record is logged, and the call's own
 * answer (or refusal) stands.
 */
export async function recordHostKeyUseApart(
  db: PrismaClient,
  key: { appKeyId: string; appId: string },
  action: HostKeyAction,
  detail: { operationId?: string | null; count?: number | null; refusedCode?: string | null } = {},
): Promise<void> {
  const mark = () => {
    const cover = mcpCallCover.getStore();
    if (!cover) return;
    if (detail.refusedCode != null) cover.separate.refusal = true; else cover.separate.admitted = true;
  };
  try {
    const hostId = await hostOfKeyForRecord(db, key);
    if (!hostId) return mark(); // no host key: nothing is ever written for this call
    // #6234: a GraphQL request that holds its uses writes them as its one row at its end (settleRequestHostKeyUses).
    const held = { appKeyId: key.appKeyId, appId: key.appId, hostId, action, operationId: detail.operationId ?? null, count: detail.count ?? null, refusedCode: detail.refusedCode ?? null, xid: null };
    if (holdHostKeyUse(held)) return mark();
    await db.hostKeyUse.create({
      data: {
        id: generateId(),
        appKeyId: key.appKeyId,
        appId: key.appId,
        hostId,
        action,
        operationId: detail.operationId ?? null,
        count: detail.count ?? null,
        refusedCode: detail.refusedCode ?? null,
      },
    });
    markHostKeyDoorRecorded(); // only once the row is written: a failed record is logged and must not also hide the field's row
    mark();
  } catch (err) {
    console.error('[host-key] recording a use failed:', action, ...hostKeyErrorDiagnostic(err));
  }
}

/**
 * The transactions among `xids` that COMMITTED (pg_xact_status, read from the outer client after they ended). STRICT (#7479,
 * BLIND F1): the door decides from this (through `countCommittedXids`) whether to write a row of its own, so only a
 * transaction the database says COMMITTED counts as recorded; an unplaceable or still-open one does not.
 */
async function committedXids(db: PrismaClient, xids: string[]): Promise<Set<string>> {
  if (xids.length === 0) return new Set();
  const rows = await db.$queryRaw<Array<{ xid: string }>>`
    SELECT x AS xid FROM unnest(${xids}::text[]) AS x WHERE pg_xact_status(x::xid8) = 'committed'`;
  return new Set(rows.map((r) => r.xid));
}

/**
 * The transactions among `xids` whose use STANDS (#7479 item 4): every one the database does not say ABORTED, read from the
 * outer client after they ended. `pg_xact_status` answers 'committed', 'aborted' or 'in progress', and NULL for an id too old
 * to place; only 'aborted' drops a use, so NULL keeps it, as a check that could not be read at all keeps every use
 * ({@link settleRequestHostKeyUses}): the record prefers a use too many to a use lost. A transaction still 'in progress' (a
 * sibling root still running past the bound) keeps its use too; if it rolls back later, the row holds one use too many.
 * The settlement's alone. The status is the TOP-LEVEL transaction's: a use held inside a savepoint that was rolled back, in a
 * transaction that committed, counts (it has no row to roll back; a pin in `resolvers.hostKeyUseFollowups7479.test.ts` says so).
 */
async function standingXids(db: PrismaClient, xids: string[]): Promise<Set<string>> {
  if (xids.length === 0) return new Set();
  const rows = await db.$queryRaw<Array<{ xid: string }>>`
    SELECT x AS xid FROM unnest(${xids}::text[]) AS x WHERE pg_xact_status(x::xid8) IS DISTINCT FROM 'aborted'`;
  return new Set(rows.map((r) => r.xid));
}

/**
 * #7866 (cor:agt:070:07; QVZ answered, Holger, 2026-12-21): what the request's response says about its root fields, for the
 * central recorder. `key` is the request's App key (null for anyone else: nothing is recorded centrally); `refused` holds the
 * response keys (aliases included) of the root fields the response answered with an error at their own path.
 */
export type AnsweredRoots = { key: { appKeyId: string; appId: string } | null; refused: ReadonlySet<string> };

/**
 * #7866: the `call` uses of the root fields the request ANSWERED and no door recorded. A root counts when the credential is a
 * host key ({@link hostOfKeyForRecord}: a key that never held `host:operate` records nothing), the response did not refuse it
 * (`refused`, by its response key), and no held use sits under its ordinal (a door that records covers its root, so one call
 * stays one use and no existing row changes, except an unplaceable nested use in a multi-root request: see below, where the row may list
 * `call` beside it). A refused root no door recorded still leaves nothing (QVZ: refusals stay each
 * door's job). A nested field is not a root and writes nothing (#5989). Never throws: a failure is logged and the held
 * uses are written as before.
 */
async function centralUses(db: PrismaClient, answer: AnsweredRoots, held: HeldHostKeyUse[]): Promise<HeldHostKeyUse[]> {
  try {
    if (!answer.key) return [];
    const roots = startedRootFields();
    // A use a NESTED field parked (a signing field, `AgentTask.clonedFrom`) runs outside its root's async context, so it names no root
    // (`root` is MAX_SAFE_INTEGER). With ONE root in the request that root is the one it belongs to, so it is covered; with several the
    // use cannot be placed, and every root it might belong to stays uncovered: the row may then list `call` beside it (an extra
    // action in the one row, never a missing use).
    const unplaced = roots.length === 1 && held.some((u) => u.root === Number.MAX_SAFE_INTEGER);
    const open = roots.filter((r) => !answer.refused.has(r.key) && !unplaced && !held.some((u) => u.root === r.ordinal));
    if (open.length === 0) return [];
    const hostId = await hostOfKeyForRecord(db, answer.key);
    if (!hostId) return [];
    return open.map((r, i) => ({
      root: r.ordinal, seq: held.length + i, appKeyId: answer.key!.appKeyId, appId: answer.key!.appId, hostId,
      action: 'call', operationId: null, count: null, refusedCode: null, xid: null,
    }));
  } catch (err) {
    console.error('[host-key] could not work out the answered root fields; none is recorded centrally:', err);
    return [];
  }
}

/**
 * #6234 (cor:agt:070:07; Holger, 2026-12-08, QEG-QEJ, all A): the ONE use row of a GraphQL request, written at the
 * operation's end from the OUTER client, apart from every transaction of the request, so no rollback erases it. It holds
 * what the request's root fields recorded, in root-field order (then in the order they recorded):
 * - `actions`: every distinct action, first use first (QEG); `action` is the first of them, so a client that reads only
 *   `action` reads a valid value;
 * - `count`: the sum of the counts that carry one (QEH: 3 and 4 rows is 7), null only when none does;
 * - `refusedCode`: the first refusal code (QEI), even though other parts were answered;
 * - `operationIds`: every operation a use named, no repeats, and `operationId` the first of them (Peter, team chat #193317:
 *   an audit record that dropped the second operation's id would leave that operation's report untraceable).
 * A use held in a transaction is dropped only if the database says that transaction ABORTED ({@link standingXids}); if that
 * cannot be read, or the id cannot be placed, it counts (the record keeps the use rather than lose it). One row per key: a request has one credential, so in practice one row. Nothing
 * held, nothing written. A failed write is logged and the answer stands (the loss cor:agt:070:07 already accepts).
 */
export async function settleRequestHostKeyUses(db: PrismaClient, answer?: AnsweredRoots): Promise<void> {
  const taken = takeHeldHostKeyUses();
  const xids = [...new Set(taken.flatMap((u) => (u.xid ? [u.xid] : [])))];
  let standingIds: Set<string>;
  try {
    standingIds = await standingXids(db, xids);
  } catch (err) {
    console.error('[host-key] could not tell which transactions aborted; their uses are kept:', err);
    standingIds = new Set(xids);
  }
  // #7866: a root is covered only by a use that STANDS (a rolled-back door's use records nothing, so its root is not covered).
  const standing = taken.filter((u) => u.xid === null || standingIds.has(u.xid));
  const held = answer ? [...standing, ...(await centralUses(db, answer, standing))] : standing;
  if (held.length === 0) return;
  const kept = held.sort((a, b) => a.root - b.root || a.seq - b.seq);
  const byKey = new Map<string, HeldHostKeyUse[]>();
  for (const u of kept) byKey.set(u.appKeyId, [...(byKey.get(u.appKeyId) ?? []), u]);
  for (const uses of byKey.values()) {
    const first = uses[0]!;
    const actions = [...new Set(uses.map((u) => u.action))];
    const operationIds = [...new Set(uses.flatMap((u) => (u.operationId === null ? [] : [u.operationId])))];
    const counts = uses.flatMap((u) => (u.count === null ? [] : [u.count]));
    try {
      await db.hostKeyUse.create({
        data: {
          id: generateId(),
          appKeyId: first.appKeyId,
          appId: first.appId,
          hostId: first.hostId,
          action: actions[0]!,
          actions,
          operationId: operationIds[0] ?? null,
          ...(operationIds.length > 0 ? { operationIds } : {}),
          count: counts.length === 0 ? null : counts.reduce((a, b) => a + b, 0),
          refusedCode: uses.find((u) => u.refusedCode !== null)?.refusedCode ?? null,
        },
      });
    } catch (err) {
      console.error('[host-key] recording a request\'s use failed:', actions.join(','), err);
      // #7479 item 5: one use the table refuses must not take the others with it. The request's one row is refused as a whole,
      // so each use is written as a row of its own (the same shape a one-action request leaves), and the one that cannot be
      // stored alone is logged and left out. A request then leaves several rows only when its one row could not be written.
      // Only a refusal by the table's own CHECKs (a use the row cannot hold): a dropped connection may have committed the row, and a retry would duplicate it.
      if (uses.length > 1 && String((err as { message?: unknown })?.message ?? err).includes('chk_host_key_uses')) for (const u of uses) await recordOneUse(db, u);
    }
  }
}

/** One held use as a row of its own: the fallback of {@link settleRequestHostKeyUses}. Never throws; a refused write is logged. */
async function recordOneUse(db: PrismaClient, u: HeldHostKeyUse): Promise<void> {
  try {
    await db.hostKeyUse.create({
      data: {
        id: generateId(), appKeyId: u.appKeyId, appId: u.appId, hostId: u.hostId, action: u.action, actions: [u.action],
        operationId: u.operationId, ...(u.operationId === null ? {} : { operationIds: [u.operationId] }), count: u.count, refusedCode: u.refusedCode,
      },
    });
  } catch (err) {
    console.error('[host-key] recording one use of a request failed; it is left out:', u.action, err);
  }
}

/** The call being recorded by its own door, or by an enclosing {@link recordedKeyCall}: a nested wrapper must not record it a second time. */
const suppressNestedUseRecording = new AsyncLocalStorage<true>();

/** Run `fn` as a call whose host-key use its caller records itself (the `recordingRefusal` doors, #1881), so the shared read wrappers write no second row. */
export function runAsSelfRecordedKeyCall<T>(fn: () => Promise<T>): Promise<T> {
  return suppressNestedUseRecording.run(true, fn);
}

/**
 * A refusal's code, when it carries one the use record can hold: the code the client sees. #5817: an
 * {@link EntityNotFoundError} (`AppNotFoundError`, ...) is not a GraphQLError; `formatError` maps its class to its own
 * `code` on the wire, so the record reads the same `code` (it would otherwise record INTERNAL_SERVER_ERROR for a
 * not-found the client receives as, e.g., APP_NOT_FOUND).
 */
function refusalCodeOf(e: unknown): string | null {
  const code = e instanceof EntityNotFoundError ? e.code : (e as { extensions?: { code?: unknown } } | null)?.extensions?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null;
}

/**
 * #5810 (cor:agt:070:07, "every call counts as a use: reads included, and calls the platform refuses") and #5988: how
 * many rows an answer that is a LIST or ONE OBJECT carries, for the use record (the `HostKeyUse.count` SDL description):
 * an absent answer is 0, a list its length, anything else one object. It never looks inside an object: a door whose
 * answer is a page or holds several lists passes its own counter (`recordedKeyCall`'s `countOf`, `withReadableApp`'s
 * `opts.countOf`, `withReadableTask`'s `countOf`), because only the door knows which of its fields are the rows. Before
 * #5988 this guessed from a fixed list of array names, so a page under any other name counted as 1.
 */
export { countListOrOne } from '../../../core/lib/keyCallUse.js';

/**
 * #5810: record ONE use of an App key for the call `fn` makes, apart from the call's own transaction, from the OUTER
 * client (never a transaction client, so a rollback of the call cannot erase it): an admitted call records
 * `action` with its count, a refusal records its code as `refusedCode` (an unexpected failure with no code of its own records `INTERNAL_SERVER_ERROR`), and an answer the call gives as
 * "absent" (null) is a use of count 0. A key that never held `host:operate` records nothing (it is not a host key,
 * `recordHostKeyUseApart`). A failed record is logged and the call's answer stands. Inside a call that is already
 * being recorded (an outer wrapper, or a `recordingRefusal` door that records for itself) it records nothing, so one
 * call is one row. `countOf` is the door's own counter of the rows its answer carried (#5988: required, never inferred;
 * {@link countListOrOne} for a list or a single object); null records refusals only (a door that admits no key: an
 * admitting door must record its admitted call too). Two different nulls (#6147): a `countOf` FUNCTION that answers null
 * records an ADMITTED call with no count (#5815: the `signing` write doors; a signing FIELD read's operation row is also
 * written with a null count, by `settleSigningFieldUse`, through the same slot); a `countOf` that IS null records
 * refusals only and writes nothing for an admitted call.
 */
export async function recordedKeyCall<T>(
  db: PrismaClient,
  key: { appKeyId: string; appId: string },
  action: HostKeyAction,
  fn: () => Promise<T>,
  countOf: ((answer: T) => number | null) | null,
): Promise<T> {
  if (suppressNestedUseRecording.getStore()) return fn();
  let answer: T;
  try {
    answer = await suppressNestedUseRecording.run(true, fn);
  } catch (e) {
    // An unexpected failure (a database error, a plain Error) is a call the key made too: one row, the fixed code
    // INTERNAL_SERVER_ERROR, the original error rethrown unchanged.
    await recordHostKeyUseApart(db, key, action, { refusedCode: refusalCodeOf(e) ?? 'INTERNAL_SERVER_ERROR' });
    throw e;
  }
  if (countOf) await recordHostKeyUseApart(db, key, action, { count: countOf(answer) });
  return answer;
}

/** The refusal code of an MCP tool result: the structured error code the fault and rate-limit results carry, else its leading `[code]` (`[bad_user_input] ...`) upper-cased, else the fixed `TOOL_REFUSED`. */
export function mcpRefusalCodeOf(result: unknown): string {
  const r = result as { structuredContent?: { error?: { code?: unknown } }; content?: Array<{ text?: unknown }> } | null;
  const structured = r?.structuredContent?.error?.code;
  if (typeof structured === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(structured)) return structured;
  const text = r?.content?.[0]?.text;
  const m = typeof text === 'string' ? /^\[([A-Za-z][A-Za-z0-9_]{0,63})\]/.exec(text) : null;
  return m ? m[1]!.toUpperCase() : 'TOOL_REFUSED';
}

/**
 * #5814 (cor:agt:070:07: "every call counts as a use ... calls the platform refuses"): record ONE use of an App key for the
 * MCP tool call `fn` makes, at the one dispatch boundary every tool registers through. From the OUTER client, after the call
 * returned, never inside the call's transaction. A tool that answers `isError`, or throws, records its refusal code; an
 * answered call records no code. Count is null (a tool's answer has no uniform row count).
 *
 * One call, one row, judged on what actually committed: a row a door wrote in a write of its own, or in the call's
 * transaction and COMMITTED (checked by id: a rolled-back row is not there), stands for an admitted call. A REFUSED call
 * needs a refusal row: when the only rows are admitted ones (a door recorded its read, then the tool refused) the refusal is
 * recorded here too, because cor:agt:070:07 records a refusal in a write of its own. A key that never held `host:operate`
 * records nothing. A failed record is logged and the call's answer stands.
 *
 * #6858 F3, kept on purpose: since #6716 a call by a key that was a host key when the call ARRIVED never gets here (it is
 * refused in front of every tool). The host-key branches of this function and the door-dedupe above still serve one case:
 * a scope granted while a tool call is already running. That call is not refused (it passed the check before the grant), and
 * it is recorded by its outcome. `recordHostKeyUse` and `recordHostKeyUseApart` stay too: the GraphQL doors use them.
 * A deliberate test: server.hostKeyMcpRefused6716.test.ts, 'a scope granted while a tool call is running'.
 */
export async function recordedMcpToolCall<T>(
  db: PrismaClient,
  key: { appKeyId: string; appId: string },
  fn: () => Promise<T>,
): Promise<T> {
  const cover: McpCallCover = { separate: { admitted: false, refusal: false }, inCallTx: [] };
  let result: T;
  const settle = async (refusedCode: string | null): Promise<void> => {
    const ids = cover.inCallTx.map((r) => r.id);
    const committed = ids.length === 0 ? new Set<string>() : new Set((await db.hostKeyUse.findMany({ where: { id: { in: ids } }, select: { id: true } }).catch(() => [])).map((r) => r.id));
    const rows = cover.inCallTx.filter((r) => committed.has(r.id));
    const hasRefusal = cover.separate.refusal || rows.some((r) => r.refusal);
    const hasAdmitted = cover.separate.admitted || rows.some((r) => !r.refusal);
    if (refusedCode !== null ? hasRefusal : hasAdmitted || hasRefusal) return;
    await recordHostKeyUseApart(db, key, 'mcp', refusedCode !== null ? { refusedCode } : {});
  };
  try {
    result = await mcpCallCover.run(cover, fn);
  } catch (e) {
    await settle(refusalCodeOf(e) ?? 'INTERNAL_SERVER_ERROR');
    throw e;
  }
  const refused = (result as { isError?: unknown } | null)?.isError === true;
  await settle(refused ? mcpRefusalCodeOf(result) : null);
  return result;
}
