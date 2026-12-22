/**
 * hadron-server#7100 (Scope 2): every background loop the server starts writes a `job.pass` line and a pass span.
 *
 * The inventory reads the source: every `start…Loop`/`…Listener`/`…Subscriber`/`…Line` the composition calls (in
 * `server.ts` and in the modules' job registries, `src/modules/<m>/jobs/<m>Jobs.ts`) must be in the closed lists below,
 * and each loop's file must name its job with an exported constant and run its pass through `runJobPass` with it. A new
 * loop started without a pass line, or a loop whose pass line is removed, fails here.
 *
 * One loop with steps is then run for real, to show the line and the span come out of the loop and not only out of the
 * helper (jobLine7098.test.ts tests the helper).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { MetricReader } from '@opentelemetry/sdk-metrics';
import type { PrismaClient } from '../../generated/prisma/index.js';
import { redirectLogOutput } from '../../shared/lib/log/index.js';
import { createTelemetry } from '../../shared/lib/telemetry/otel.js';
import { setSpanSink, shutdownSpanSink } from '../../shared/lib/telemetry/spans.js';
import { SECRET_SWEEP_JOB, startSecretSweepLoop } from '../../modules/platform/jobs/secretSweep.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

/**
 * The loops, each with the file that names its job and runs its pass. The 29 of #7100's Scope 2 and the two that #7098
 * already passed. `startEmbeddingWorkerLoop` only nudges the shared dispatcher, whose drain is the pass (dispatcher.ts).
 */
const LOOPS: Record<string, { file: string; constant: string; job: string }> = {
  startGitMirrorObligationSweepLoop: { file: 'src/tools/gh/jobs/sweepGitMirrorObligations.ts', constant: 'GIT_MIRROR_SWEEP_JOB', job: 'git-mirror-sweep' },
  startAnonymousMemoryCleanupLoop: { file: 'src/modules/core/jobs/cleanupAnonymousMemories.ts', constant: 'ANONYMOUS_MEMORY_CLEANUP_JOB', job: 'anonymous-memory-cleanup' },
  startRateBucketCleanupLoop: { file: 'src/modules/auth/lib/rateLimit/maintenance.ts', constant: 'RATE_BUCKET_CLEANUP_JOB', job: 'rate-bucket-cleanup' },
  startMergeConsentSweepLoop: { file: 'src/modules/auth/jobs/sweepMergeConsents.ts', constant: 'MERGE_CONSENT_SWEEP_JOB', job: 'merge-consent-sweep' },
  startUsageGrowthReportLoop: { file: 'src/modules/analytics/jobs/usageGrowthReport.ts', constant: 'USAGE_GROWTH_REPORT_JOB', job: 'usage-growth-report' },
  startUsageReadFoldLoop: { file: 'src/modules/analytics/jobs/foldReadUsageEvents.ts', constant: 'USAGE_READ_FOLD_JOB', job: 'usage-read-fold' },
  startCreditExpirySweepLoop: { file: 'src/modules/billing/jobs/expireCreditGrants.ts', constant: 'CREDIT_EXPIRY_SWEEP_JOB', job: 'credit-expiry-sweep' },
  startChatToolTeardownSweepLoop: { file: 'src/modules/platform/jobs/sweepChatToolTeardown.ts', constant: 'CHAT_TOOL_TEARDOWN_SWEEP_JOB', job: 'chat-tool-teardown-sweep' },
  startSecretSweepLoop: { file: 'src/modules/platform/jobs/secretSweep.ts', constant: 'SECRET_SWEEP_JOB', job: 'secret-sweep' },
  startPiiAccessSweepLoop: { file: 'src/modules/platform/jobs/piiAccessSweep.ts', constant: 'PII_ACCESS_SWEEP_JOB', job: 'pii-access-sweep' },
  startPasskeyCeremonySweepLoop: { file: 'src/modules/auth/jobs/sweepPasskeyCeremonies.ts', constant: 'PASSKEY_CEREMONY_SWEEP_JOB', job: 'passkey-ceremony-sweep' },
  startSecretChangeSweepLoop: { file: 'src/modules/platform/jobs/sweepSecretChanges.ts', constant: 'SECRET_CHANGE_SWEEP_JOB', job: 'secret-change-sweep' },
  startOauthClientGcLoop: { file: 'src/modules/auth/jobs/gcOauthClients.ts', constant: 'OAUTH_CLIENT_GC_JOB', job: 'oauth-client-gc' },
  startGrantLapseSweepLoop: { file: 'src/modules/platform/jobs/sweepGrantLapse.ts', constant: 'GRANT_LAPSE_SWEEP_JOB', job: 'grant-lapse-sweep' },
  startUserDeletionNoticeLoop: { file: 'src/modules/auth/jobs/sendUserDeletionNotices.ts', constant: 'USER_DELETION_NOTICE_JOB', job: 'user-deletion-notice' },
  startPasskeyRegistrationNoticeLoop: { file: 'src/modules/auth/jobs/sendPasskeyRegistrationNotices.ts', constant: 'PASSKEY_REGISTRATION_NOTICE_JOB', job: 'passkey-registration-notice' },
  startAssetJanitorLoop: { file: 'src/modules/core/jobs/janitorAssets.ts', constant: 'ASSET_JANITOR_JOB', job: 'asset-janitor' },
  startAssetScanSweepLoop: { file: 'src/modules/core/jobs/scanPendingAssets.ts', constant: 'ASSET_SCAN_SWEEP_JOB', job: 'asset-scan-sweep' },
  startOrphanObjectReaperLoop: { file: 'src/modules/core/jobs/reapOrphanAssetObjects.ts', constant: 'ASSET_ORPHAN_SWEEP_JOB', job: 'asset-orphan-sweep' },
  startAssetBytesSweepLoop: { file: 'src/modules/core/jobs/sweepAssetBytes.ts', constant: 'ASSET_BYTES_SWEEP_JOB', job: 'asset-bytes-sweep' },
  startSessionReaperLoop: { file: 'src/modules/platform/jobs/reapSessions.ts', constant: 'SESSION_REAPER_JOB', job: 'session-reaper' },
  startMcpTransportSweepLoop: { file: 'src/composition/mcp/transportRegistry.ts', constant: 'MCP_TRANSPORT_SWEEP_JOB', job: 'mcp-transport-sweep' },
  startAccountLoginExpirySweepLoop: { file: 'src/modules/team/jobs/accountLoginExpirySweep.ts', constant: 'ACCOUNT_LOGIN_EXPIRY_JOB', job: 'account-login-expiry' },
  startPendingEdgePromotionSweepLoop: { file: 'src/modules/core/jobs/promotePendingEdges.ts', constant: 'PENDING_EDGE_PROMOTION_JOB', job: 'pending-edge-promotion' },
  startSessionKeySweepLoop: { file: 'src/modules/core/lib/sessionKeyCache.ts', constant: 'SESSION_KEY_SWEEP_JOB', job: 'session-key-sweep' },
  startAppKeyCacheSweepLoop: { file: 'src/modules/platform/lib/secrets/appKeys.ts', constant: 'APP_KEY_CACHE_SWEEP_JOB', job: 'app-key-cache-sweep' },
  startEmbeddingWorkerLoop: { file: 'src/modules/core/services/embedding/dispatcher.ts', constant: 'EMBEDDING_WORKER_JOB', job: 'embedding-worker' },
  startAppRunSweepLoop: { file: 'src/modules/platform/jobs/appRuns.ts', constant: 'APP_RUN_SWEEP_JOB', job: 'app-run-sweep' },
  startSchedulerLoop: { file: 'src/modules/platform/jobs/scheduler.ts', constant: 'SCHEDULER_JOB', job: 'scheduler' },
  // #7098
  startTaskStallEvaluatorLoop: { file: 'src/modules/proj/jobs/taskStallEvaluator.ts', constant: 'TASK_STALL_JOB', job: 'task-stall' },
  startTaskMatcherLoop: { file: 'src/modules/proj/jobs/taskMatcher.ts', constant: 'TASK_MATCHER_JOB', job: 'task-matcher' },
};

/** Started, but not jobs with a pass (#7100, Scope 2): bus listeners react to messages; the minute line is #7098's. */
const NOT_LOOPS = ['startEmbeddingBusListener', 'startGitMirrorSubscriber', 'startAppRunBusListener', 'startProcessMinuteLine'];

/** The files the composition starts jobs from: the server and each module's job registry. */
function startingFiles(): string[] {
  const files = ['src/composition/server.ts'];
  for (const module of readdirSync(join(ROOT, 'src/modules'))) {
    const registry = `src/modules/${module}/jobs/${module}Jobs.ts`;
    if (existsSync(join(ROOT, registry))) files.push(registry);
  }
  return files;
}

const STARTER_CALL = /\b(start[A-Z]\w*(?:Loop|Listener|Subscriber|Line))\(/g;

describe('#7100 every loop the server starts has a pass line', () => {
  it('the composition starts exactly the closed list, the 29 of Scope 2 included', () => {
    const started = new Set<string>();
    for (const file of startingFiles()) {
      const source = read(file).replace(/^\s*(\/\/|\*).*$/gm, ''); // calls only, not comments
      for (const [, name] of source.matchAll(STARTER_CALL)) started.add(name);
    }
    expect([...started].sort()).toEqual([...Object.keys(LOOPS), ...NOT_LOOPS].sort());
    expect(Object.keys(LOOPS)).toHaveLength(31);
  });

  it.each(Object.entries(LOOPS))('%s names its job and runs its pass through runJobPass', (_starter, { file, constant, job }) => {
    const source = read(file);
    expect(source).toContain(`export const ${constant} = '${job}';`);
    expect(source).toMatch(new RegExp(`\\brunJobPass\\(${constant}\\b`));
  });

  it('every job name is distinct', () => {
    const names = Object.values(LOOPS).map((l) => l.job);
    expect(new Set(names).size).toBe(names.length);
  });
});

/** A metric reader collected by hand, so this test reaches no OTLP endpoint. */
class TestReader extends MetricReader {
  protected onForceFlush(): Promise<void> { return Promise.resolve(); }
  protected onShutdown(): Promise<void> { return Promise.resolve(); }
}

const undo: Array<() => void> = [];
afterEach(async () => {
  while (undo.length) undo.pop()!();
  await shutdownSpanSink();
  vi.useRealTimers();
});

describe('#7100 a loop with steps writes its line and its spans', () => {
  it('the secret sweep: one job.pass line with its three steps, a pass span with a child per step, a failed leg counted', async () => {
    const lines: Array<Record<string, unknown>> = [];
    undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
    const exporter = new InMemorySpanExporter();
    const telemetry = createTelemetry({ ratio: 0, exporter, processor: 'simple', metricReader: new TestReader() });
    setSpanSink(telemetry.sink);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let passes = 0;
    const loop = startSecretSweepLoop({} as PrismaClient, {
      initialDelayMs: 0,
      intervalMs: 60 * 60 * 1000,
      legs: {
        autoDelete: async () => { passes++; return 1; },
        purgeVersions: async () => ({ purged: 2, more: false }),
        purgeEvents: async () => { throw Object.assign(new Error('gone'), { code: 'P2028' }); },
      },
    });
    try {
      await vi.waitFor(() => expect(lines.some((l) => l.event === 'job.pass')).toBe(true));
    } finally {
      loop.stop();
    }
    expect(passes).toBe(1);
    const line = lines.find((l) => l.event === 'job.pass')!;
    expect(line).toMatchObject({ job: SECRET_SWEEP_JOB, outcome: 'ok', failed_steps: 1 });
    expect((line.steps as Array<{ step: string; outcome: string }>).map((s) => [s.step, s.outcome])).toEqual([
      ['auto-delete', 'ok'], ['purge-versions', 'ok'], ['purge-events', 'P2028'],
    ]);
    expect(quiet).toHaveBeenCalled(); // the leg's own warning is still written

    const spans = exporter.getFinishedSpans();
    const pass = spans.find((s) => s.name === SECRET_SWEEP_JOB)!;
    expect(pass).toBeDefined(); // a job pass is kept at any request ratio, 0 included
    expect(spans.filter((s) => s.parentSpanContext?.spanId === pass.spanContext().spanId).map((s) => s.name).sort())
      .toEqual(['auto-delete', 'purge-events', 'purge-versions']);
    await telemetry.metrics.shutdown();
    await telemetry.provider.shutdown();
  });
});
