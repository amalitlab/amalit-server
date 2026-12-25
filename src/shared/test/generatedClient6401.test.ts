/**
 * hadron-server#6401 — a checkout with no generated Prisma client gets ONE refusal from globalSetup that names the
 * command, not an import failure in every test file.
 *
 * The missing client is simulated at `existsSync`: deleting the real one would break every file running beside this
 * one. `prepareRunGraphRoot` is replaced too, so that a setup which does NOT refuse stops at its first step instead of
 * provisioning databases from inside a test.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

// #8494: setup() asks the host first, before the client check: `waitForTestHold` polls a live host hold every 10 s (up to 45 min)
// and `exitIfTrainQuietHold` ends the process while a merge train holds the host. Neither is what this file pins, and both
// read the host's state, so a loaded or held host stretched a case past vitest's 5 s default, or stopped it. They are
// replaced with no-ops, so the cases judge only the check and the step after it, and keep the default timeout.
vi.mock('./testHold.js', () => ({ waitForTestHold: async () => {}, HOLD_POLL_MS: 10_000 }));
vi.mock('./trainQuietGate.js', () => ({ exitIfTrainQuietHold: () => {} }));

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

  // #8494: the same two cases while the host holds the run (a live test hold that gives up at once, a train's quiet hold).
  // The train hold names pid 1, which is no ancestor of this run, so it applies. Unreplaced, the first throws the hold's error and the second ends the process, so neither reaches the answer below.
  describe('with the host holding the run', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'gc6401-'));
      const holdFile = join(dir, 'test-hold');
      writeFileSync(holdFile, 'another-run');
      vi.stubEnv('AMALIT_TEST_HOLD_FILE', holdFile);
      vi.stubEnv('AMALIT_TEST_HOLD_TOKEN', 'this-run');
      vi.stubEnv('AMALIT_TEST_HOLD_MAX_WAIT_S', '0');
      vi.stubEnv('TRAIN_QUIET_DIR', dir);
      writeFileSync(join(dir, 'hold.json'), JSON.stringify({ train: 'train-x', pid: 1, since: 1, expires: Math.floor(Date.now() / 1000) + 3600 }));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });

    it('still refuses with the command when the client is missing', async () => {
      state.clientMissing = true;
      await expect(setup()).rejects.toThrow(COMMAND);
    });

    it('still goes on to provision when the client is there', async () => {
      state.clientMissing = false;
      await expect(setup()).rejects.toThrow('PROVISIONING_REACHED');
    });
  });
});
