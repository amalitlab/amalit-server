/**
 * How the server pins read an Express app's routes and middleware (hadron-server#6899). Moved from `serverFrame6899.test.ts`
 * (pull request 2) and made to answer the three pins deferred from #7992 (comment 7962875911), for pull request 4:
 *
 * - {@link layersOf}: one line a layer, independent of Node's list of HTTP methods. `app.all` registers one handler for every
 *   method the running Node knows (Node 22 added `QUERY`), so a route that answers every method is written `ALL`, and its
 *   handler counted once.
 * - {@link layerIdentities}: the same lines, each with a digest of its handler's source text (`Function.prototype.toString`),
 *   so two servers' layers are compared by the function that runs, not by name: two closures of the same mount function have
 *   the same source and the same digest; a handler of another function, under the same name and path, has another. The digest
 *   does NOT see the closure: two closures of one function over different values (another database, another option) have the
 *   same digest, so what a handler was handed is pinned by the tests that call it, not here.
 * - {@link MOUNT_SWITCHES}: the environment the pins build a server in. Every variable that decides what is mounted is set,
 *   so the list does not depend on the shell it runs in (`serverFrame6899.test.ts` pins that no other switch changes it).
 */
import type { Express } from 'express';
import { createHash } from 'node:crypto';
import { METHODS } from 'node:http';

type Handle = ((...args: unknown[]) => unknown) & { stack?: Layer[] };
type Layer = { name: string; regexp?: RegExp; handle: Handle; route?: { path: string; methods: Record<string, boolean>; stack: Layer[] } };

/** The variables that decide what a server mounts: the passkey switches (`auth/lib/signing/surface.ts`), both on. */
export const MOUNT_SWITCHES: Readonly<Record<string, string>> = {
  PASSKEY_SIGNING_ENABLED: 'true',
  PASSKEY_REGISTRATION_ENABLED: 'true',
};

const EVERY_METHOD = METHODS.map((m) => m.toLowerCase());

/** A digest of the handler's source text only: not of the variables it closes over. */
function digest(handle: Handle): string {
  return createHash('sha256').update(Function.prototype.toString.call(handle)).digest('hex').slice(0, 12);
}

function walk(app: Express, withDigest: boolean): string[] {
  const flat = (stack: Layer[]): string[] => stack.flatMap((l) => {
    if (l.route) {
      const keys = Object.keys(l.route.methods);
      const all = l.route.methods._all === true || EVERY_METHOD.every((m) => keys.includes(m));
      const handlers = all ? [...new Set(l.route.stack.map((s) => s.handle))] : l.route.stack.map((s) => s.handle);
      const line = `${all ? 'ALL' : keys.join(',').toUpperCase()} ${l.route.path} x${handlers.length}`;
      return [withDigest ? `${line} ${handlers.map(digest).join(',')}` : line];
    }
    if (l.handle.stack) return flat(l.handle.stack);
    const line = `use ${l.name} ${String(l.regexp)}`;
    return [withDigest ? `${line} ${digest(l.handle)}` : line];
  });
  return flat((app as unknown as { _router: { stack: Layer[] } })._router.stack);
}

/** The app's layers in order: `METHOD path xN` for a route, `use name regexp` for middleware. */
export function layersOf(app: Express): string[] {
  return walk(app, false);
}

/** {@link layersOf}, each line ending in the digest of the source of what runs. */
export function layerIdentities(app: Express): string[] {
  return walk(app, true);
}
