/**
 * #6715 fix forward (task AT0.14574.3): one MCP access map per tool call for a platform admin's point reads of Agents'
 * instructions. #6826 took the platform role off those rows, so each such point read built the caller's whole access map
 * (`getMemoryAccess`, some twenty statements); a tool that reads several of them built it once per memory.
 *
 * The memo lives for one scope, opened by `withMemoryAccessMemo` around each MCP tool call at the one dispatch boundary
 * (`src/composition/mcp/server.ts`), and nowhere else. It is never keyed on the caller alone: MCP keeps one auth object per
 * connection across requests, so a map kept on it would outlive the request that built it. Within the scope it is keyed
 * on the database client AND the caller, so a gate asked inside a transaction (another client) never reuses a map built
 * outside it. Outside a scope nothing is memoized: every call builds its own map, as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

type AccessMap = Map<string, string>;
/** The scope's memo, in a holder so {@link forgetMemoizedMemoryAccess} can replace it for the rest of the scope. */
type Memo = { maps: WeakMap<object, WeakMap<object, Promise<AccessMap>>>; reads: WeakMap<object, WeakMap<object, Map<string, Promise<boolean>>>> };

const scope = new AsyncLocalStorage<Memo>();

/** Run `fn` with a fresh memo: one MCP tool call. A nested call opens its own. */
export function withMemoryAccessMemo<T>(fn: () => T): T {
  return scope.run({ maps: new WeakMap(), reads: new WeakMap() }, fn);
}

/**
 * Forget every map the current scope has built, for the rest of it. Called when the caller's App changes inside a
 * tool call (`pinActiveApp`, composition/mcp/server.ts): a map is keyed on the caller object, whose `appId` the pin
 * rewrites, so a map built before the pin would answer for the old App (#7039, Riana SECURITY P3 1 and 2).
 */
export function forgetMemoizedMemoryAccess(): void {
  const memo = scope.getStore();
  if (memo) { memo.maps = new WeakMap(); memo.reads = new WeakMap(); }
}

/**
 * The caller's access map for this client, built once per scope. A build that fails is not kept. The map is shared by
 * every reader in the scope: read it, never change it.
 */
export function memoizedMemoryAccess(db: object, caller: object, build: () => Promise<AccessMap>): Promise<AccessMap> {
  const memo = scope.getStore();
  if (!memo) return build();
  let byCaller = memo.maps.get(db);
  if (!byCaller) memo.maps.set(db, byCaller = new WeakMap());
  const known = byCaller.get(caller);
  if (known) return known;
  const pending = build();
  byCaller.set(caller, pending);
  pending.catch(() => { if (byCaller!.get(caller) === pending) byCaller!.delete(caller); });
  return pending;
}

/**
 * hadron-internal#82 (item 3): the answer of the point read gate (`canReadMemory`) for one memory, asked once per scope, that is once per MCP
 * tool call (the same boundary as the access map above). `key` carries everything that can change the answer besides the memory: the gate's
 * options (`EXPLICIT_REF`, `withoutShare`). Keyed on the database client and the caller exactly as the map is, so a check made inside a
 * transaction (another client: every write door's) never reads or fills it, and it is never kept on the connection's auth object, so a grant
 * revoked between two tool calls is judged afresh by the second. Outside a scope nothing is memoized. A refusal to answer (a rejection) is
 * not kept. {@link forgetMemoizedMemoryAccess} drops it with the maps.
 */
export function memoizedMemoryRead(db: object, caller: object, key: string, build: () => Promise<boolean>): Promise<boolean> {
  const memo = scope.getStore();
  if (!memo) return build();
  let byCaller = memo.reads.get(db);
  if (!byCaller) memo.reads.set(db, byCaller = new WeakMap());
  let answers = byCaller.get(caller);
  if (!answers) byCaller.set(caller, answers = new Map());
  const known = answers.get(key);
  if (known) return known;
  const pending = build();
  answers.set(key, pending);
  pending.catch(() => { if (answers!.get(key) === pending) answers!.delete(key); });
  return pending;
}
