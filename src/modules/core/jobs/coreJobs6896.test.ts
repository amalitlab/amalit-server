/**
 * hadron-server#6896: `core`'s jobs, as its manifest lists them, keep the order and the switches they had in
 * `src/composition/server.ts`: off in tests, otherwise off only when their own switch is `true`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { coreJobs } from './coreJobs.js';

afterEach(() => { vi.unstubAllEnvs(); });

const SWITCHES: Record<string, string | null> = {
  anonymousMemoryCleanup: 'DISABLE_ANON_CLEANUP',
  assetJanitor: 'DISABLE_ASSET_JANITOR',
  assetScanSweep: 'DISABLE_ASSET_SCAN_SWEEP',
  assetOrphanSweep: 'DISABLE_ASSET_ORPHAN_SWEEP',
  pgvectorVersion: null,
  assetBytesSweep: 'DISABLE_ASSET_BYTES_SWEEP',
  pendingEdgeSweep: 'DISABLE_PENDING_EDGE_SWEEP',
  sessionKeySweep: null,
  embeddingWorker: 'DISABLE_EMBED_WORKER',
};

describe('#6896 core\'s jobs', () => {
  it('are the nine the server started, in the same order', () => {
    expect(coreJobs.map((j) => j.name)).toEqual(Object.keys(SWITCHES));
  });

  // LOCAL F2 on #7501: each job's start calls the loop it started in server.ts, read from this module's source.
  it('each starts its own loop, as server.ts did', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./coreJobs.ts', import.meta.url), 'utf8');
    const STARTS: Record<string, string[]> = {
      anonymousMemoryCleanup: ['startAnonymousMemoryCleanupLoop(db)'],
      assetJanitor: ['startAssetJanitorLoop(db)'],
      assetScanSweep: ['startAssetScanSweepLoop(db)'],
      assetOrphanSweep: ['startOrphanObjectReaperLoop(db)'],
      pgvectorVersion: ['checkPgvectorAtBoot(db)'],
      assetBytesSweep: ['startAssetBytesSweepLoop(db)'],
      pendingEdgeSweep: ['startPendingEdgePromotionSweepLoop(db)'],
      sessionKeySweep: ['startSessionKeySweepLoop()'],
      embeddingWorker: ['assertEmbeddingObligationsReconciled(db)', 'startEmbeddingWorkerLoop(db)', 'startEmbeddingBusListener(db)'],
    };
    const names = coreJobs.map((j) => j.name);
    expect(Object.keys(STARTS)).toEqual(names);
    names.forEach((name, i) => {
      const from = src.indexOf(`name: '${name}'`);
      const to = i + 1 < names.length ? src.indexOf(`name: '${names[i + 1]}'`) : src.length;
      const entry = src.slice(from, to);
      for (const call of STARTS[name]) expect(entry, `${name} starts ${call}`).toContain(call);
    });
  });

  it('are all off in tests', () => {
    for (const job of coreJobs) expect(job.disabledReason()).toBe('NODE_ENV=test');
  });

  it('outside tests, each is off only when its own switch is true', () => {
    vi.stubEnv('NODE_ENV', 'production');
    for (const job of coreJobs) {
      for (const flag of Object.values(SWITCHES)) if (flag) vi.stubEnv(flag, '');
      expect(job.disabledReason()).toBeNull();
      const own = SWITCHES[job.name];
      for (const flag of Object.values(SWITCHES)) {
        if (!flag) continue;
        vi.stubEnv(flag, 'true');
        expect(job.disabledReason()).toBe(flag === own ? `${flag}=true` : null);
        vi.stubEnv(flag, 'false');
        expect(job.disabledReason()).toBeNull();
        vi.stubEnv(flag, '');
      }
    }
  });
});
