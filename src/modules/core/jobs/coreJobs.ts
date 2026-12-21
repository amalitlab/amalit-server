/**
 * `core`'s background jobs (hadron-server#6896), in the order the server starts them: the manifest's `jobs`
 * (`module.ts`). Each is off in tests and behind its own switch, as it was in `src/composition/server.ts`; the
 * composition starts the list in one loop and starts nothing whose {@link ModuleJob.disabledReason} is not `null`.
 */
import type { ModuleJob } from '../../../shared/lib/moduleManifest.js';
import { db } from '../../../shared/integrations/db/client.js';
import { startAnonymousMemoryCleanupLoop } from './cleanupAnonymousMemories.js';
import { startAssetJanitorLoop } from './janitorAssets.js';
import { startAssetScanSweepLoop } from './scanPendingAssets.js';
import { startOrphanObjectReaperLoop } from './reapOrphanAssetObjects.js';
import { startAssetBytesSweepLoop } from './sweepAssetBytes.js';
import { startPendingEdgePromotionSweepLoop } from './promotePendingEdges.js';
import { assertEmbeddingObligationsReconciled, startEmbeddingBusListener, startEmbeddingWorkerLoop } from './embedNodes.js';
import { checkPgvectorAtBoot } from '../services/embedding/vectors.js';
import { startSessionKeySweepLoop } from '../lib/sessionKeyCache.js';
import { isEmbeddingConfigured } from '../lib/embedding/index.js';
import { INDEXED_MEMORY_WHERE } from '../lib/embedding/indexing.js';

/** Off in tests; otherwise off when `flag` is `true`. */
function offInTestsOr(flag?: string): () => string | null {
  return () => {
    if (process.env.NODE_ENV === 'test') return 'NODE_ENV=test';
    if (flag !== undefined && process.env[flag] === 'true') return `${flag}=true`;
    return null;
  };
}

export const coreJobs: readonly ModuleJob[] = [
  {
    // Purge expired anonymous memories hourly.
    name: 'anonymousMemoryCleanup',
    disabledReason: offInTestsOr('DISABLE_ANON_CLEANUP'),
    start: () => { startAnonymousMemoryCleanupLoop(db); },
  },
  {
    // Purge soft-deleted assets past their 24h recovery window (object first, then the row). Before this the janitor
    // had no schedule at all — it only ran when someone invoked the file by hand, so expired assets' bytes
    // accumulated in the bucket indefinitely.
    name: 'assetJanitor',
    disabledReason: offInTestsOr('DISABLE_ASSET_JANITOR'),
    start: () => { startAssetJanitorLoop(db); },
  },
  {
    // #896 — retry sweep for assets stuck in scanStatus PENDING (inline scan at complete-upload is the primary path;
    // this settles rows the inline pass couldn't). No-ops per run when SCAN_TOOL_URL is unset.
    name: 'assetScanSweep',
    disabledReason: offInTestsOr('DISABLE_ASSET_SCAN_SWEEP'),
    start: () => { startAssetScanSweepLoop(db); },
  },
  {
    // #889: daily sweep for object-store objects with no Asset row — the catch-all for every leak path the retention
    // janitor cannot see (cascaded rows, encrypted memories, abandoned uploads). Deletes on the ABSENCE of a row, so
    // it is dry-run until an operator sets ASSET_ORPHAN_REAP_ENABLED=true.
    name: 'assetOrphanSweep',
    disabledReason: offInTestsOr('DISABLE_ASSET_ORPHAN_SWEEP'),
    start: () => { startOrphanObjectReaperLoop(db); },
  },
  {
    // #2772: read the pgvector version once so the `vector.iterative_scan_unsupported` line (older than 0.8.0)
    // appears at startup. It never throws and never refuses to start: an older version just uses the exact scan.
    name: 'pgvectorVersion',
    disabledReason: offInTestsOr(),
    start: () => { void checkPgvectorAtBoot(db); },
  },
  {
    // #1140: hourly bounded sweep for Asset rows whose bytes are missing from object storage — the mirror of the
    // orphan sweep. Read-only against the store; raises the `asset.bytes_missing` alarm.
    name: 'assetBytesSweep',
    disabledReason: offInTestsOr('DISABLE_ASSET_BYTES_SWEEP'),
    start: () => { startAssetBytesSweepLoop(db); },
  },
  {
    // PendingEdge rows retargeted to stable node ids are durable retry work. The inline timer is only a latency
    // optimization; this sweep recovers the relationship after a restart or transient promotion failure.
    name: 'pendingEdgeSweep',
    disabledReason: offInTestsOr('DISABLE_PENDING_EDGE_SWEEP'),
    start: () => { startPendingEdgePromotionSweepLoop(db); },
  },
  {
    // #1114 — the session-key cache's TTL sweep, on its OWN timer. Deliberately NOT gated on DISABLE_SESSION_REAPER:
    // an eviction policy for process-held key material must not be reachable through another subsystem's off switch
    // (#1120 review, Codex P2).
    name: 'sessionKeySweep',
    disabledReason: offInTestsOr(),
    start: () => { startSessionKeySweepLoop(); },
  },
  {
    // 033 — embedding worker sweep (retries / restarts / backfill). Skipped in tests (which drive
    // embedNode/drainEmbeddingQueue directly). Warns if any memory is vector-indexed but no embedding endpoint is
    // configured. Its start is awaited: the jobs after it in the server start once the obligations are checked.
    name: 'embeddingWorker',
    disabledReason: offInTestsOr('DISABLE_EMBED_WORKER'),
    start: async () => {
      // No legacy timestamp-only work may slip into the new token worker. Serving writes
      // remains available with explicit pending status if operator reconciliation is needed.
      let embeddingReady = false;
      try { await assertEmbeddingObligationsReconciled(db); embeddingReady = true; }
      catch (error) { console.error('[embed-worker] admission stays closed:', error); }
      if (embeddingReady) startEmbeddingWorkerLoop(db);
      // Same-process bus listener (spec 039): near-instant retries + backfill
      // drains via embed.wake.v1. No-op (null) when NATS_URL is unset — the
      // sweep loop above is the standalone fallback (D-2026-06-17-004).
      if (embeddingReady) startEmbeddingBusListener(db).catch((err) => {
        // A subscribe/consumer failure (broker auth, incompatible durable)
        // must not become an unhandled rejection that can take boot down —
        // the sweep loop above keeps draining regardless (PR-489 review,
        // Codex P2 + Gemini).
        console.error('[embed-worker] failed to start bus listener (sweep continues):', err);
      });
      void db.memory
        .count({ where: { ...INDEXED_MEMORY_WHERE, deletedAt: null } })
        .then((n) => {
          if (n > 0 && !isEmbeddingConfigured()) {
            console.warn(
              `[embed-worker] ${n} memory(ies) have vectorIndexEnabled but EMBEDDING_API_URL is unset — ` +
                `nodes will queue (embeddingPendingAt) but not embed until an endpoint is configured.`,
            );
          }
        })
        .catch(() => {});
    },
  },
];
