/**
 * hadron-server#6899 (pull request 4): the entry point of the memory-only server (`./server.ts`), in the same image as the
 * full server's (`../index.ts`). Run it as `node --import tsx src/composition/memoryOnly/index.ts`. It never imports
 * `../hooks.ts` or `../server.ts`: its registers are filled by `./fill.ts`, so no code of a module above `core` is loaded
 * (`src/composition/test/memoryOnlyImports6899.test.ts`).
 */
import '../instrument.js'; // Sentry — must be imported before any other module
import 'dotenv/config';
import './fill.js';
import { createReadiness } from '../api/health.js';
import { serve } from '../lib/serve.js';
import { createMemoryOnlyServer } from './server.js';

const port = Number(process.env.PORT ?? 4000);
const readiness = createReadiness();
const app = await createMemoryOnlyServer({ readiness });

serve(app, {
  readiness,
  port,
  announce: [['GraphQL:', '/core/v1/graphql'], ['MCP:', '/mcp'], ['Modules:', '/modules']],
  // Nothing to sync at start: no memory of this server has a Git source to read (`tools/gh` is not here).
  startup: async () => {},
  startupFailure: 'Startup failed:',
  // `/mcp` is served with nothing held between requests (`./mcp.ts`), so no stream is held open.
  releaseHeld: async () => 0,
});
