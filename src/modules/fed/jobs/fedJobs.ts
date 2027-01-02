import type { ModuleJob } from '../../../shared/lib/moduleManifest.js';
import { db } from '../../../shared/integrations/db/client.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { startReportOpenClaimsLoop } from './reportOpenClaims.js';
import { startDirectoryLoop, startFeedLoop, startPrefixLengthLoop, startReissueLoop, startRehomeLoop } from './feedJobs.js';
import { startRegistryRowSweepLoop } from './sweepRegistryRows.js';

const offUnlessRegistry = (): string | null => {
  if (process.env.NODE_ENV === 'test') return 'NODE_ENV=test';
  return activeRegistryConfig() ? null : 'no registry is configured';
};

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
  // amalit-server#8929: the copy of the registry's directory, at boot and every 4 minutes.
  { name: 'refreshDirectory', disabledReason: offUnlessRegistry, start: () => { startDirectoryLoop(db); } },
  { name: 'refreshPrefixLength', disabledReason: offUnlessRegistry, start: () => { startPrefixLengthLoop(db); } },
  // The feed: a pull at boot, then a check every minute that pulls after 15 minutes without word from the registry.
  { name: 'pullFeed', disabledReason: offUnlessRegistry, start: () => { startFeedLoop(db); } },
  // amalit-server#8938: one step of a reissue, when the registry has one open; nothing is sent otherwise.
  { name: 'reissueWatch', disabledReason: offUnlessRegistry, start: () => { startReissueLoop(db); } },
  // amalit-server#8938: asks again for the rehomes people asked for; it sends nothing for anyone who did not ask.
  { name: 'rehomePoll', disabledReason: offUnlessRegistry, start: () => { startRehomeLoop(db); } },
];
