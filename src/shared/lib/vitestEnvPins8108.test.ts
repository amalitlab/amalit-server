/**
 * #8108: vitest.config.ts pins the AMALIT_ twin of every former name it blanks.
 *
 * `readRenamedEnv` (renamedEnv.ts) reads AMALIT_<name> first and HADRON_<name> only when the first is unset or blank, and Prisma loads a
 * dev machine's `.env` into every test worker. A config that blanks only the former name leaves the current one open: a value in `.env`
 * reaches any test that reads `process.env` (and `readRenamedEnv`), and CI, which has no `.env`, never sees it. The pins below are what
 * keeps the suite the same on both. To see the variable with the pin missing, run the file with the names set in the command's
 * environment (a stand-in for `.env`; vitest's `test.env` overrides an inherited value, and only a pin makes it do so):
 * `AMALIT_LOG_DETAIL=verbose AMALIT_PORT_FILE=/x pnpm test src/shared/lib/vitestEnvPins8108.test.ts`.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readRenamedEnv } from './renamedEnv.js';

// The config sits outside `src/` (tsc's rootDir), so it is loaded by path at run time rather than imported.
const configPath = fileURLToPath(new URL('../../../vitest.config.ts', import.meta.url));
const loaded = (await import(/* @vite-ignore */ configPath)) as { default: { test?: { env?: Record<string, string> } } };
const pins = loaded.default.test?.env ?? {};

/** The names whose former spelling the config blanks, as they are read through readRenamedEnv (without the prefix). */
const NAMES = ['PORT_FILE', 'LOG_DETAIL', 'SLOW_REQUEST_MS', 'MIGRATIONS_REFUSED', 'COMMIT_SHA', 'CHAT_ON_COMPLETE_SKIP_METRICS', 'ASSET_SCAN_AUTO_CLEAN'];
/** A name whose current spelling another change pins (#8105 adds AMALIT_TRACE_PRISMA_ENGINE); drop it from here once that has merged. */
const PINNED_ELSEWHERE = new Set(['TRACE_PRISMA_ENGINE']);
/** The encryption key is not blank: the suite pins one fixed key (an AES-256 key of zero bytes) under the current name. */
const KEYS = new Set(['ENCRYPTION_KEY']);

const formerNames = Object.keys(pins).filter((k) => k.startsWith('HADRON_')).map((k) => k.slice('HADRON_'.length));

describe('#8108 vitest.config.ts pins the current name beside every former one', () => {
  it('has the AMALIT_ twin of every HADRON_ name it pins (a new former-name pin needs its twin)', () => {
    const missing = formerNames.filter((n) => !PINNED_ELSEWHERE.has(n) && pins[`AMALIT_${n}`] === undefined);
    expect(missing).toEqual([]);
  });

  it.each(NAMES)('pins AMALIT_%s blank, so it counts as unset', (name) => {
    expect(formerNames).toContain(name);
    expect(pins[`AMALIT_${name}`]).toBe('');
  });

  it('pins the encryption key under the current name to a fixed non-blank value', () => {
    for (const name of KEYS) {
      expect(pins[`HADRON_${name}`]).toBe('');
      expect(pins[`AMALIT_${name}`]).toMatch(/^0{64}$/);
    }
  });

  // These two see what a worker sees: process.env after vitest applied `test.env` over whatever the dev machine had.
  it.each(NAMES)('reaches the worker blank, under both spellings: %s', (name) => {
    expect(process.env[`AMALIT_${name}`] ?? '').toBe('');
    expect(process.env[`HADRON_${name}`] ?? '').toBe('');
  });

  it.each(NAMES)('%s reads as unset through readRenamedEnv', (name) => {
    expect(readRenamedEnv(name)).toBeUndefined();
  });
});
