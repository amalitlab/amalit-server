import type { ModuleJob } from '../../../shared/lib/moduleManifest.js';
import { db } from '../../../shared/integrations/db/client.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { startReportOpenClaimsLoop } from './reportOpenClaims.js';
import { startRegistryRowSweepLoop } from './sweepRegistryRows.js';

/** `fed`'s background jobs, in start order. */
export const fedJobs: readonly ModuleJob[] = [
  {
    // amalit-server#8922: expired pending links and used link ids. Off in tests, and on an island, which has none.
    name: 'registryRowSweep',
    disabledReason: () => {
      if (process.env.NODE_ENV === 'test') return 'NODE_ENV=test';
      return activeRegistryConfig() ? null : 'no registry is configured';
    },
    start: () => { startRegistryRowSweepLoop(db); },
  },
  {
    // amalit-server#8927: reports the open claims at boot and every minute. Off in tests, and on an island, which makes no call.
    name: 'reportOpenClaims',
    disabledReason: () => {
      if (process.env.NODE_ENV === 'test') return 'NODE_ENV=test';
      return activeRegistryConfig() ? null : 'no registry is configured';
    },
    start: () => { startReportOpenClaimsLoop(db); },
  },
];
