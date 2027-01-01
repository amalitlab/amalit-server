/**
 * hadron-server#7097 — the unit of work a request line describes: one GraphQL request, or one MCP request and each tool
 * call it carries. An AsyncLocalStorage holder shaped like requestActor.ts, free of any telemetry library.
 *
 * The route opens a scope ({@link runInWorkScope}); the code that knows what the work is names it ({@link nameWork},
 * {@link setWorkOutcome}, {@link noteCaller}); the database client counts its operations into it
 * ({@link recordDbOperation}). Every value held here is one the server chose: a surface, a schema root field or a
 * registered tool name, a caller kind, a stable error code and counts. Nothing a client sent is stored.
 *
 * The MCP SDK dispatches a JSON-RPC batch's tool calls concurrently under one request, so each call runs in a child
 * scope of its own ({@link runInChildWorkScope}); a database operation counts in the call's scope and in every scope
 * above it.
 *
 * #7098: a background job's pass is a scope too (surface `job`, jobLine.ts), and each of its steps a child scope.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

/** #7098: `job` is one pass of a background job (jobLine.ts), its steps the child scopes. */
export type WorkSurface = 'graphql' | 'mcp' | 'job';
/** Whether the request presented a session that bound, one that was refused, or none. */
export type WorkSession = 'bound' | 'refused' | 'none';

/** #7099 (3b): one database operation kept for a span. The model and operation are Prisma's own names, never a value. */
export interface DbSpanRecord {
  /** The Prisma model, or null for a raw query. */
  readonly model: string | null;
  readonly operation: string;
  /** `performance.now()` when the operation started. */
  readonly startedAt: number;
  readonly ms: number;
  readonly failed: boolean;
  /**
   * #7100: a span the database engine reported (`AMALIT_TRACE_PRISMA_ENGINE`, prismaEngine.ts), not an operation of its
   * own: it is not one of the scope's `db_ops`. Its operation is a fixed label (`engine.db_query`).
   */
  readonly engine?: true;
}

export interface WorkScope {
  readonly surface: WorkSurface;
  readonly parent: WorkScope | null;
  /** `performance.now()` when the scope opened. */
  readonly startedAt: number;
  /** Set when a child scope's work ends; a root scope's duration is read when its response closes. */
  durationMs: number | null;
  name: string | null;
  operationType: string | null;
  callerKind: string | null;
  session: WorkSession | null;
  outcome: string | null;
  dbOps: number;
  dbMs: number;
  dbRows: number;
  /** #7099 (3b): the operations run directly in this scope that may become spans; null until the first (spans.ts). */
  dbSpans: DbSpanRecord[] | null;
  /** #7490: on a root scope, how many records its whole tree holds in `dbSpans`; the total is bounded (spans.ts). */
  dbSpansHeld: number;
  readonly children: WorkScope[];
}

const storage = new AsyncLocalStorage<WorkScope>();

function newScope(surface: WorkSurface, parent: WorkScope | null): WorkScope {
  return {
    surface, parent, startedAt: performance.now(), durationMs: null, name: null, operationType: null, callerKind: null,
    session: null, outcome: null, dbOps: 0, dbMs: 0, dbRows: 0, dbSpans: null, dbSpansHeld: 0, children: [],
  };
}

/** A fresh root scope for one request; enter it with {@link runInWorkScope}. */
export function newWorkScope(surface: WorkSurface): WorkScope {
  return newScope(surface, null);
}

/** Run `fn` (and everything it awaits or schedules) inside `scope`. */
export function runInWorkScope<T>(scope: WorkScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/** The scope of the work being done, or undefined outside one (jobs, scripts, tests). */
export function currentWorkScope(): WorkScope | undefined {
  return storage.getStore();
}

/**
 * Run `fn` in a child of the current scope (one MCP tool call), and time it. Outside any scope `fn` just runs. Awaited
 * inside the scope, as requestActor.ts's scopes are, so a lazy PrismaPromise still counts here.
 */
export async function runInChildWorkScope<T>(fn: () => T | PromiseLike<T>): Promise<T> {
  const parent = storage.getStore();
  if (!parent) return await fn();
  const child = newScope(parent.surface, parent);
  parent.children.push(child);
  try {
    return await storage.run(child, async () => await fn());
  } finally {
    child.durationMs = performance.now() - child.startedAt;
  }
}

/** The root of the current scope (the request), or undefined outside one. */
export function rootWorkScope(): WorkScope | undefined {
  let scope = storage.getStore();
  while (scope?.parent) scope = scope.parent;
  return scope;
}

/**
 * Record a unit of work that never ran in a scope of its own (an MCP tool call the SDK refused before any handler), as
 * a finished child of `scope` with no time and no database work.
 */
export function addRefusedChild(scope: WorkScope, name: string, operationType: string | null, outcome: string): void {
  const child = newScope(scope.surface, scope);
  child.durationMs = 0;
  child.name = name;
  child.operationType = operationType;
  child.outcome = outcome;
  scope.children.push(child);
}

/** Name the current scope: the operation type and the server-side name (never a client's operation name). */
export function nameWork(name: string, operationType: string | null = null): void {
  const scope = storage.getStore();
  if (!scope) return;
  scope.name = name;
  scope.operationType = operationType;
}

/** Record the outcome of the current scope: `ok` or a stable error code. The first error code recorded stands. */
export function setWorkOutcome(outcome: string): void {
  const scope = storage.getStore();
  if (!scope) return;
  if (scope.outcome === null || scope.outcome === 'ok') scope.outcome = outcome;
}

/** Record who called (a kind from `callerKind`, never an identifier) and the session the request bound. */
export function noteCaller(callerKind: string, session: WorkSession): void {
  const scope = storage.getStore();
  if (!scope) return;
  scope.callerKind = callerKind;
  scope.session = session;
}

/** Record only that the request's session was refused (a superseded session refuses before the caller is noted). */
export function noteSessionRefused(): void {
  const scope = storage.getStore();
  if (scope) scope.session = 'refused';
}

/**
 * Count one database operation in the current scope and every scope above it. Outside a scope it counts nowhere.
 * requestLine.ts relies on the roll-up: a batch's own work is the root's totals minus its calls' totals (#8015).
 */
export function recordDbOperation(ms: number, rows: number): void {
  for (let scope = storage.getStore(); scope; scope = scope.parent ?? undefined) {
    scope.dbOps += 1;
    scope.dbMs += ms;
    scope.dbRows += rows;
  }
}
