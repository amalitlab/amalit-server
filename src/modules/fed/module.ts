/**
 * fed's manifest (amalit-server#8921): what `fed` contributes to a server. It has no part of the API and no HTTP
 * mount yet.
 */
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { fillFedSlots } from './fill.js';
import { fedJobs } from './jobs/fedJobs.js';

export { fillFedSlots } from './fill.js';

export const fedModule = defineModule({ name: 'fed', jobs: fedJobs, routes: {}, fill: fillFedSlots });
