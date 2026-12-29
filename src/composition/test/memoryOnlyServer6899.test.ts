/**
 * hadron-server#6899, pull request 4: the memory-only server (`src/composition/memoryOnly/server.ts`) is built from the full
 * server's parts, and its routes and middleware are the full server's, in the full server's order, less what belongs to a
 * module it lacks. The three pins deferred from #7992 (comment 7962875911):
 *
 * 1. the two servers' layers are compared by what runs (`layerIdentities`: each handler's source), not by name;
 * 2. the session step: a named session is refused, an empty header names none, and the user is published for the revision's
 *    editor (the refusals on `<path>/schema` are compared with the full server in `memoryOnlyParity6899.test.ts`);
 * 3. the layer list does not depend on Node's method list or on the environment (`serverLayers.ts`, `MOUNT_SWITCHES`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request } from 'express';
import type { PrismaClient } from '../../generated/prisma/index.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { currentActor, emptyActor, requestActorStorage } from '../../shared/lib/requestActor.js';
import { memoryOnlySessionStep, MEMORY_ONLY_MODULE_NAMES } from '../memoryOnly/server.js';
import { createMemoryOnlyServerOnCleanDb, createServerOnCleanDb } from './startServerFixture.js';
import { layerIdentities, layersOf, MOUNT_SWITCHES } from './serverLayers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const HERE = dirname(fileURLToPath(import.meta.url));

afterEach(() => { vi.unstubAllEnvs(); });

/** Whether `part` is `whole` with some lines left out, the rest in the same order. */
function isSubsequence(part: readonly string[], whole: readonly string[]): { ok: boolean; missing?: string } {
  let at = 0;
  for (const line of part) {
    while (at < whole.length && whole[at] !== line) at++;
    if (at === whole.length) return { ok: false, missing: line };
    at++;
  }
  return { ok: true };
}

describe('#6899 PR 4: the memory-only server\'s routes and middleware', () => {
  it('are the golden list, with the sign-in switches on', async () => {
    for (const [name, value] of Object.entries(MOUNT_SWITCHES)) vi.stubEnv(name, value);
    const expected = readFileSync(join(HERE, 'memoryOnly6899.layers.txt'), 'utf8').trimEnd().split('\n');
    expect(layersOf(await createMemoryOnlyServerOnCleanDb())).toEqual(expected);
  }, 60_000);

  it('are the full server\'s, by what runs, in its order, less what a module above core mounts', async () => {
    for (const [name, value] of Object.entries(MOUNT_SWITCHES)) vi.stubEnv(name, value);
    const memoryOnly = layerIdentities(await createMemoryOnlyServerOnCleanDb());
    const full = layerIdentities(await createServerOnCleanDb());
    const fit = isSubsequence(memoryOnly, full);
    expect(fit, `not on the full server, by source and in order: ${fit.missing}`).toEqual({ ok: true });
    // The comparison sees what runs: the same lines without their digests would still fit, a digest changed would not.
    expect(isSubsequence(memoryOnly.map((l) => l.replace(/ [0-9a-f,]+$/, ' 000000000000')), full).ok).toBe(false);
    // What it leaves out: the whole-schema endpoint (its schema route and its middleware). A GraphQL endpoint is a
    // route for its schema and middleware mounted at its path (`use … /^\/<path>\/?…/`).
    const at = (path: string) => memoryOnly.filter((l) => l.includes(` ${path} x`) || l.includes(`/^${path.replace(/\//g, '\\/')}\\/?`));
    expect(at('/graphql')).toEqual([]);
    expect(at('/graphql/schema')).toEqual([]);
    expect(at('/core/v1/graphql').length).toBeGreaterThan(5);
    expect(at('/auth/v1/graphql').length).toBeGreaterThan(5);
    expect(at('/core/v1/graphql/schema')).toHaveLength(1);
    // The same probe finds them on the full server, so an empty answer above is not a probe that finds nothing.
    const fullAt = (path: string) => full.filter((l) => l.includes(` ${path} x`) || l.includes(`/^${path.replace(/\//g, '\\/')}\\/?`));
    expect(fullAt('/graphql').length).toBeGreaterThan(5);
    // `/mcp` (pull request 5) is mounted by the one function both servers call (`mcp/mcpRoutes.ts`): the same three routes, the
    // same layers by what runs, in the same order.
    expect(fullAt('/mcp').length).toBeGreaterThan(0);
    expect(at('/mcp')).toEqual(fullAt('/mcp'));
  }, 90_000);

  it('records the two modules it has', () => {
    expect(MEMORY_ONLY_MODULE_NAMES).toEqual(['auth', 'core']);
  });
});

describe('#6899 PR 4: the session step of a server with no sessions', () => {
  const request = (headers: Record<string, string | string[]>) => ({ headers } as unknown as Request);
  const bind = async (headers: Record<string, string | string[]>, userId: string | null = 'u-1') => {
    const auth = { userId } as AuthContext;
    let published: string | null | undefined;
    await requestActorStorage.run(emptyActor(), async () => {
      await memoryOnlySessionStep.bind(request(headers), {} as PrismaClient, auth);
      published = currentActor().userId ?? null;
    });
    return { refused: auth.sessionBindingRefused === true, published };
  };

  it('refuses a named session under either header name, the first of several values included', async () => {
    expect(await bind({ 'x-amalit-session': 's-1' })).toEqual({ refused: true, published: 'u-1' });
    expect(await bind({ 'x-hadron-session': 's-1' })).toEqual({ refused: true, published: 'u-1' });
    expect(await bind({ 'x-amalit-session': ['s-1', 's-2'] })).toEqual({ refused: true, published: 'u-1' });
  });

  it('names no session with no header or an empty one, and still publishes the user for the editor of a revision', async () => {
    expect(await bind({})).toEqual({ refused: false, published: 'u-1' });
    expect(await bind({ 'x-amalit-session': '' })).toEqual({ refused: false, published: 'u-1' });
    expect(await bind({}, null)).toEqual({ refused: false, published: null });
  });

  it('has no refusal of its own', () => {
    expect(memoryOnlySessionStep.isRefusal(new Error('x'))).toBe(false);
  });
});
