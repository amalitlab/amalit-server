/**
 * A registry call with a time limit (amalit-server#9393; shared since #10020 by the confirm and the pull after a suspend).
 */
import { RegistryUnavailable } from '../../auth/lib/registry/registryUnavailable.js';

/**
 * `run`'s answer, or `RegistryUnavailable` when it takes longer than `ms`. At the limit the signal handed to `run` is aborted, so the
 * request is cut off here instead of left to finish; an answer that still arrives is never read (amalit-server#9393). What the registry
 * had already committed stays committed: the caller says who closes that.
 */
export async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new RegistryUnavailable());
    }, ms);
  });
  const call = run(controller.signal);
  call.catch(() => {});
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}
