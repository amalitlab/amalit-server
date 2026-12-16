// #5845: the preload samples both MCP seams from where run.sh STAGES it in a stack (/app/scripts/e2e/diagnose/, three levels
// below the root), not only from scripts/diagnose/ (preload6160.test.mjs). #6160's two-level path missed in a stack, so every
// stack sample read 'not sampled'. Here the preload and its sampler are copied three levels down, as run.sh does.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');

test('from the staged depth the preload samples the registry and the sessionless in-flight counters', () => {
  const staged = mkdtempSync(join(repo, 'scripts', 'e2e', 'diag5845-'));   // <repo>/scripts/e2e/<x>/ : three levels down
  const dir = mkdtempSync(join(tmpdir(), 'diag-5845-'));
  try {
    for (const f of ['preload.mjs', 'sampler.mjs']) copyFileSync(join(here, f), join(staged, f));
    mkdirSync(dir, { recursive: true });
    const entry = join(dir, 'index.ts');
    writeFileSync(entry, 'setTimeout(() => {}, 6000);\n');
    const samples = join(dir, 'samples.jsonl');
    const r = spawnSync(process.execPath, ['--import', 'tsx', '--import', join(staged, 'preload.mjs'), entry], {
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, DIAG_SAMPLES_PATH: samples, DIAG_SAMPLE_MS: '200', HADRON_DIAG_KEY: 'synthetic-not-a-key' },
    });
    expect(r.status, r.stderr).toBe(0);
    const rows = readFileSync(samples, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.kind === 'sample');
    const both = rows.filter((o) => typeof o.mcp === 'object' && o.mcp && typeof o.sessionless === 'object' && o.sessionless);
    expect(both.length, `mcp/sessionless values: ${JSON.stringify(rows.map((o) => [o.mcp, o.sessionless]))}`).toBeGreaterThan(0);
    expect(both[0].mcp).toMatchObject({ sessions: 0, inFlight: 0 });
    expect(both[0].sessionless).toEqual({ inFlight: 0, principals: 0, maxPerPrincipal: 0 });
  } finally {
    rmSync(staged, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
