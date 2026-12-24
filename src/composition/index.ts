import './instrument.js'; // Sentry — must be imported before any other module
import 'dotenv/config';
import '../modules/platform/lib/automation/config.js';
import { createServer } from './server.js';
import { controller } from './controller/controller.js';
import { db } from '../shared/integrations/db/client.js';
import { createReadiness } from './api/health.js';
import { recordCredentialSwitchOn } from '../modules/platform/lib/workerSessionCredential.js';
import { assertCredentialSwitchSafe } from './credentialSwitchGuard.js';
import { serve } from './lib/serve.js';
import { closeMcpTransportsForShutdown } from './mcp/server.js';

const port = Number(process.env.PORT ?? 4000);

// #2998 (cor:api:270:01): what GET /ready reads. Only the first startup
// attempt below is tracked; a later POST /reload never changes readiness.
const readiness = createReadiness();

// #7701 item 4: with the switch on, the start is refused unless S4's reach rule narrows a credential (throws). Before
// createServer, which starts the job loops, so a refused start starts nothing (the registers are filled on import).
assertCredentialSwitchSafe();

const app = await createServer({ readiness });

// #1880 (S3): with the switch on, the first start records it and ends every worker session credential issued before, before
// one can be presented. A database that does not answer must not stop the server: a presentation asks this again.
await recordCredentialSwitchOn(db).then(
  (done) => { if (done?.ended) console.log(`worker session credentials: first switch-on, ${done.ended} issued before it ended`); },
  (err) => console.error('worker session credentials: the switch-on was not recorded at start; the first presentation retries it:', err),
);

// #6899 (pull request 4): listening and stopping are one function for both entry points (`lib/serve.ts`).
serve(app, {
  readiness,
  port,
  announce: [['GraphQL:', '/graphql'], ['MCP:    ', '/mcp']],
  // Sync graphs in the background (non-blocking)
  startup: () => controller.startup(),
  startupFailure: 'Startup graph sync failed:',
  // #3797: held MCP streams end before the listener closes.
  releaseHeld: closeMcpTransportsForShutdown,
});
