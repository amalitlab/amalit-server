import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

// amalit-server#7101: the database-operation budget (src/composition/test/dbOpsBudget7101.dbops.test.ts) runs on its own,
// in the db-ops-budget workflow, and is left out of the default suite (vitest.config.ts). Same setup, env and database as
// the suite; only the files differ.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['src/**/*.dbops.test.ts'],
    exclude: (base.test?.exclude ?? []).filter((pattern) => pattern !== '**/*.dbops.test.ts'),
  },
});
