import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

// hadron-server#8502: the probe files keepFailedClone8502.child.test.ts runs in a child `vitest run` (one that fails, one whose
// beforeAll throws, one that passes). Same setup, env and database as the suite; only the files differ, and the default suite
// never collects a `*.probe.ts`.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ['src/shared/test/fixtures/keepFailed8502/*.probe.ts'] },
});
