// #6160 (p03f2): the preload resolves the MCP registry seam inside the repository. Before the fix its import climbed
// one directory too far (`../../../src/...` from scripts/diagnose/ is outside the checkout), the import's rejection
// was swallowed, and every sample read `mcp: 'not sampled'`. This is a real process: tsx registered, the preload
// loaded, a stand-in entry named index.ts kept alive for a few samples.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

test('after tsx is registered the preload samples the MCP registry, not "not sampled"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'diag-6160-'));
  try {
    // The preload acts only when argv[1] ends in index.ts; this one idles long enough for the lazy import and samples.
    const entry = join(dir, 'index.ts');
    writeFileSync(entry, 'setTimeout(() => {}, 6000);\n');
    const samples = join(dir, 'samples.jsonl');
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', join(here, 'preload.mjs'), entry], {
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, DIAG_SAMPLES_PATH: samples, DIAG_SAMPLE_MS: '200', HADRON_DIAG_KEY: 'synthetic-not-a-key' },
    });
    expect(r.status, r.stderr).toBe(0);
    const rows = readFileSync(samples, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.kind === 'sample');
    expect(rows.length).toBeGreaterThan(0);
    const sampled = rows.filter((o) => typeof o.mcp === 'object' && o.mcp !== null);
    expect(sampled.length, `mcp values: ${JSON.stringify(rows.map((o) => o.mcp))}`).toBeGreaterThan(0);
    expect(sampled[0].mcp).toMatchObject({ sessions: 0, inFlight: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
