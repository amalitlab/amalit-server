/**
 * hadron-server#6401 — a checkout with no generated Prisma client gets ONE refusal from globalSetup that names the
 * command, not an import failure in every test file.
 *
 * The missing client is simulated at `existsSync`: deleting the real one would break every file running beside this
 * one. `prepareRunGraphRoot` is replaced too, so that a setup which does NOT refuse stops at its first step instead of
 * provisioning databases from inside a test.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setup } from './globalSetup.js';

const state = vi.hoisted(() => ({ clientMissing: true, asked: [] as string[] }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const existsSync: typeof real.existsSync = (path) => {
    if (!String(path).replaceAll('\\', '/').endsWith('/src/generated/prisma/index.js')) return real.existsSync(path);
    state.asked.push(String(path));
    return !state.clientMissing;
  };
  return { ...real, existsSync, default: { ...real, existsSync } };
});

vi.mock('./graphRoot.js', () => ({
  prepareRunGraphRoot: () => {
    throw new Error('PROVISIONING_REACHED');
  },
  removeRunGraphRoot: () => {},
}));

// #8494: each case awaits setup(), whose first call imports globalSetup's whole module graph and runs up to the mocked
// provisioning step in this process. On a saturated full test:all that cold work took longer than vitest's 5 s default
// (hadron-internal#29's build), though both paths behave correctly. The whole file gets headroom, as branchRead5412 does,
// and the assertions are unchanged.
vi.setConfig({ testTimeout: 30_000 });

/** Generating does not connect, so the URL only has to parse; it names the test database, never the dev one. */
const COMMAND = 'DATABASE_URL=postgresql://holger@localhost:5432/hadron_test pnpm exec prisma generate';

describe('globalSetup with no generated Prisma client (#6401)', () => {
  beforeEach(() => {
    state.asked = [];
  });

  it('refuses before any provisioning, and names the exact command', async () => {
    state.clientMissing = true;
    await expect(setup()).rejects.toThrow(COMMAND);
  });

  it('goes on to provision when the client is there', async () => {
    state.clientMissing = false;
    await expect(setup()).rejects.toThrow('PROVISIONING_REACHED');
    // The check looked at this checkout's own client, not at a path that happens never to exist.
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    expect(state.asked).toHaveLength(1);
    expect(real.existsSync(state.asked[0])).toBe(true);
  });
});
