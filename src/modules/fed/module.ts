/**
 * fed's manifest (amalit-server#8921): what `fed` contributes to a server. It has no part of the API. Its one HTTP mount is the
 * registry's push (amalit-server#8929, `POST /fed/push`).
 */
import { defineModule } from '../../shared/lib/moduleManifest.js';
import { mountPushRoutes } from './api/pushRoutes.js';
import { fillFedSlots } from './fill.js';
import { fedJobs } from './jobs/fedJobs.js';

export { fillFedSlots } from './fill.js';

export const fedModule = defineModule({ name: 'fed', jobs: fedJobs, routes: { push: mountPushRoutes }, fill: fillFedSlots });
