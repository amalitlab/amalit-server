/**
 * hadron-server#6899 (pull request 4): how a server of this image listens and stops, one function for both entry points
 * (`../index.ts`, the full server, and `../memoryOnly/index.ts`). Moved here from `../index.ts`, no statement changed: the
 * port file (#851), the HTTP timeouts (#851), the first startup that `/ready` reads (#2998), and the stopping drain window
 * (#3021), the settled stop of the HTTP listener and the embedding worker (#446, #3845), the span sink (#7099) and the
 * database disconnect.
 *
 * It loads nothing of a module above `core` (`src/composition/test/memoryOnlyImports6899.test.ts`): what a server starts
 * after it listens, and what it holds open, are passed in.
 */
import type { Express } from 'express';
import type { Server } from 'node:http';
import { db } from '../../shared/integrations/db/client.js';
import type { Readiness } from '../api/health.js';
import { stoppingDrainWindowMs } from '../../shared/lib/stoppingDrainWindow.js';
import { applyHttpTimeouts } from '../../shared/lib/httpTimeouts.js';
import { clearPortFile, portFilePath, writePortFile } from '../../shared/lib/portFile.js';
import { closeListenerOutcome } from './listenerClose.js';
import { errorToken, logFailedShutdownSteps, type EmbeddingStopOutcomes, type StepOutcome } from '../../shared/lib/shutdownSteps.js';
import { stopProcessMinuteLine } from '../../shared/lib/telemetry/processLine.js';
import { stopFormerNameLine } from '../../shared/lib/telemetry/formerNameLine.js';
import { shutdownSpanSink } from '../../shared/lib/telemetry/spans.js';
import { SERVICE_NAME } from '../../shared/lib/serviceName.js';

/** #9709: time the drain keeps for what follows the rate memory write (the span export and the database disconnect) before its hard deadline. */
const RATE_MEMORY_STOP_RESERVE_MS = 3_000;

/** What the entry point hands to {@link serve}. */
export interface ServeOptions {
  readonly readiness: Readiness;
  readonly port: number;
  /** The lines that name what this server serves, logged once it listens (each after `<label>: http://localhost:<port>`). */
  readonly announce: ReadonlyArray<readonly [label: string, path: string]>;
  /** The first startup, begun once the server listens; `/ready` answers `starting` until it settles. */
  readonly startup: () => Promise<unknown>;
  /** Logged with the error when the first startup fails. */
  readonly startupFailure: string;
  /** Ends the connections the server holds open on purpose, before the listener closes (the full server's MCP streams). */
  readonly releaseHeld: () => Promise<unknown>;
}

/** Listens on `port`, and stops on SIGTERM or SIGINT. */
export function serve(app: Express, { readiness, port, announce, startup, startupFailure, releaseHeld }: ServeOptions): Server {
  clearPortFile(); // #851: a stale port from a previous run of this container must never be read by the probe
  const httpServer = app.listen(port, () => {
    // #851: the HEALTHCHECK reads the bound port from here, not from its own PORT. A failed write is loud: without the file the
    // probe falls back to PORT, then 4000, which is wrong when PORT is a Doppler secret, and the replica would read unhealthy.
    if (!writePortFile(httpServer)) console.warn(`could not write the bound port to ${portFilePath()}: the HEALTHCHECK will fall back to PORT, then 4000`);
    console.log(`${SERVICE_NAME} listening on http://localhost:${port}`);
    for (const [label, path] of announce) console.log(`${label} http://localhost:${port}${path}`);

    readiness.trackFirstStartup(startup(), (err) => {
      console.error(startupFailure, err);
    });
  });

  // #851: keep-alive above every proxy's idle reuse (a closed-under-it connection is an intermittent 502); applied
  // before the first connection can arrive on the event loop turn after listen.
  {
    const t = applyHttpTimeouts(httpServer);
    console.log(`http timeouts: keepAliveTimeout=${t.keepAliveTimeoutMs}ms headersTimeout=${t.headersTimeoutMs}ms`);
  }

  // internal#4: close admission before graceful process exit. This is a lifecycle hook,
  // not a deployment/fencing action; rollout still requires the operator's cohort boundary.
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // #2998: probes still served while draining answer /ready 503 stopping.
    readiness.markStopping();
    // #7304: writes the last partial process.minute line, then stops it (#7184).
    stopProcessMinuteLine();
    // #3021: keep accepting connections for a bounded window so a proxy polling
    // /ready sees 503 stopping before the listener closes. The hard deadline is
    // the window plus the original 10 s, so a long window never eats the drain.
    const windowMs = stoppingDrainWindowMs();
    const deadline = setTimeout(() => process.exit(1), windowMs + 10_000);
    const requestsDrained = new Promise<StepOutcome>(resolve => {
      const closeListener = () => void closeListenerOutcome(httpServer, releaseHeld).then(resolve);
      // 0 closes synchronously, exactly as before the window existed.
      if (windowMs > 0) setTimeout(closeListener, windowMs); else closeListener();
    });
    // #446: disconnect only after HTTP and the worker have settled; keep the
    // same deadline active through disconnect, and preserve the drain exit code.
    // #9622: once no request can count any more, write the rate counts memory holds (a server without the hook has none).
    // #9709: that write has a time budget that ends before the hard deadline, leaving room for the disconnect and the span export.
    const drainDeadlineAt = Date.now() + windowMs + 10_000;
    const rateMemoryWritten: Promise<StepOutcome | undefined> = requestsDrained.then(() => app.locals.stopRateMemory?.(Math.max(0, drainDeadlineAt - RATE_MEMORY_STOP_RESERVE_MS - Date.now())));
    void Promise.allSettled([requestsDrained, app.locals.stopEmbeddingWorker?.(), rateMemoryWritten]).then(async results => {
      // #3845: when the drain decides 1, say which step failed. The code itself is decided exactly as before.
      const [listener, embedding, rateMemory] = results as [PromiseSettledResult<StepOutcome>, PromiseSettledResult<EmbeddingStopOutcomes | undefined>, PromiseSettledResult<StepOutcome | undefined>];
      const rejected = (r: PromiseRejectedResult): StepOutcome => `rejected:${errorToken(r.reason)}`;
      const steps: Array<[string, StepOutcome]> = [['http_listener', listener.status === 'fulfilled' ? listener.value : rejected(listener)]];
      // (A missing hook folded to exit 1 before, since `undefined` is not truthy; the code stays, now with a name.)
      if (embedding.status === 'fulfilled' && embedding.value === undefined) steps.push(['embedding_worker', 'not_registered']);
      else if (embedding.status === 'fulfilled') steps.push(['embedding_worker', embedding.value?.worker ?? 'unreported'], ['embedding_publisher', embedding.value?.publisher ?? 'unreported']);
      else steps.push(['embedding_worker', rejected(embedding)]);
      if (rateMemory.status === 'rejected') steps.push(['rate_memory_flush', rejected(rateMemory)]);
      else if (rateMemory.value !== undefined) steps.push(['rate_memory_flush', rateMemory.value]);
      const exitCode = logFailedShutdownSteps(steps) === 0 ? 0 : 1;
      // #7679: write the former-name counts last, so the reads of the drain window are in the final line.
      stopFormerNameLine();
      // #7099: export the spans still buffered (a no-op when telemetry is off; never throws, and the deadline above holds).
      await shutdownSpanSink();
      try {
        await db.$disconnect();
      } catch {
        console.error('Prisma disconnect failed during shutdown.');
      }
      clearTimeout(deadline);
      process.exit(exitCode);
    });
  });
  return httpServer;
}
