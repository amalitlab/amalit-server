/** #4118: these tests provision their own clusters, without the application DB/graph harness. */
import { defineConfig } from 'vitest/config';
import base from '../../vitest.config.js';

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['scripts/ops/*.test.ts'],
    // No application DB or graph harness here, but the git variables that choose a repository are dropped like everywhere else (#6573).
    setupFiles: ['./src/shared/test/gitEnvSetup.ts'],
    globalSetup: [],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
