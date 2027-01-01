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
/** The two host-state steps that run before the client check; see the mocks below. */
const hostSteps = vi.hoisted(() => ({ hold: vi.fn(async () => {}), quiet: vi.fn(() => {}) }));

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
vi.mock('./testHold.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./testHold.js')>()), waitForTestHold: hostSteps.hold }));
vi.mock('./trainQuietGate.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./trainQuietGate.js')>()), exitIfTrainQuietHold: hostSteps.quiet }));

/** Generating does not connect, so the URL only has to parse; it names the test database, never the dev one. */
const COMMAND = 'DATABASE_URL=postgresql://holger@localhost:5432/hadron_test pnpm exec prisma generate';

describe('globalSetup with no generated Prisma client (#6401)', () => {
  beforeEach(() => {
    state.asked = [];
    hostSteps.hold.mockClear();
    hostSteps.quiet.mockClear();
  });

  /** The cases do not exercise a hold: they pin that setup() steps over both host steps, so a host state cannot reach them. */
  const hostStepsWereStubbed = () => {
    expect(hostSteps.hold).toHaveBeenCalledOnce();
    expect(hostSteps.quiet).toHaveBeenCalledOnce();
  };

  it('refuses before any provisioning, and names the exact command', async () => {
    state.clientMissing = true;
    await expect(setup()).rejects.toThrow(COMMAND);
    hostStepsWereStubbed();
  });

  it('goes on to provision when the client is there', async () => {
    state.clientMissing = false;
    await expect(setup()).rejects.toThrow('PROVISIONING_REACHED');
    hostStepsWereStubbed();
    // The check looked at this checkout's own client, not at a path that happens never to exist.
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    expect(state.asked).toHaveLength(1);
    expect(real.existsSync(state.asked[0])).toBe(true);
  });
});
