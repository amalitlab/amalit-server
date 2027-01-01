/**
 * #8823: pause one real mutation right after its write, with its transaction and locks still open, so a lock barrier can
 * wait for a competitor to queue behind it. One helper for the `pauseWrite` that `resolvers.agentDeletion1886` and
 * `resolvers.retireBase1885` each carried.
 *
 * `held` resolves when the write is paused (or when the holder could not be identified, below); `release()` lets it go on;
 * `holderPid()` is the backend of the paused transaction, for `waitForLockWaitersBlockedBy`.
 *
 * A `backendPid` that throws must show as that error, not as a hang to the test's timeout: the failure is kept, `held`
 * still resolves so the test is not left waiting for a signal that never comes, the paused write throws it (its
 * transaction rolls back and frees its locks), and `holderPid()` throws it again where the test reads the pid.
 */
import { backendPid } from './lockWait.js';

type Delegate = Record<string, unknown>;

export function pausedWrite<DB extends object>(db: DB, model: string, operation: string) {
  let release!: () => void;
  let signal!: () => void;
  let pid: number | undefined;
  let failure: unknown;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = new Promise<void>((resolve) => { signal = resolve; });
  const wrapped = new Proxy(db, { get(target, property) {
    if (property !== '$transaction') return Reflect.get(target, property);
    return (callback: (tx: any) => Promise<unknown>, options: unknown) => (Reflect.get(target, '$transaction') as any).call(target, async (tx: any) => {
      const proxied = new Proxy(tx, { get(t, p) {
        if (p !== model) return Reflect.get(t, p);
        const delegate = Reflect.get(t, p) as Delegate;
        return new Proxy(delegate, { get(d, method) {
          if (method !== operation) return Reflect.get(d, method);
          return async (args: unknown) => {
            const invoke = Reflect.get(d, method) as (args: unknown) => Promise<unknown>;
            const result = await invoke.call(d, args);
            try {
              pid = await backendPid(t as never);
            } catch (error) {
              failure = error;
              signal();
              throw error;
            }
            signal();
            await gate;
            return result;
          };
        } });
      } });
      return callback(proxied);
    }, options);
  } }) as DB;
  const holderPid = () => {
    if (failure !== undefined) throw failure;
    if (pid === undefined) throw new Error('pausedWrite: nothing is paused yet');
    return pid;
  };
  return { db: wrapped, held, release, holderPid };
}
