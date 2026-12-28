// #9148 item 3: the minute-by-minute sampler in test.yml's two test lanes (test-shard and test-related) prints the load as well as
// memory. It recorded memory only, so a shard that ran 1.4 to 2.1 times slower (run 52220052133) could be inferred from timings but
// not shown. This pins that both loops carry /proc/loadavg and a short vmstat (its `st` column is CPU stolen by the host), and
// that what they add to a public log is small and holds numbers and column names only (nothing secret). The commands are run, so a
// mistyped one fails here and not in a shard.
import { test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
const wf = parse(readFileSync(join(repo, '.github/workflows/test.yml'), 'utf8'));

/** The loop body of every sampler in the workflow: the one line that echoes `[sampler] <date>`, with the job it is in. */
const samplers = [];
for (const [job, def] of Object.entries(wf.jobs)) {
  for (const step of def.steps ?? []) {
    if (typeof step.run !== 'string') continue;
    const line = step.run.split('\n').find((l) => /echo "\[sampler\] \$\(date/.test(l));
    if (line) samplers.push({ job, line: line.trim() });
  }
}

/** The commands of a loop body that print the load: its `;`-separated parts that name /proc/loadavg or vmstat. */
const loadPart = (line) => line.split('; ').filter((part) => /loadavg|vmstat/.test(part)).join('; ');
/** #9168: every `; `-separated part of the loop body, whole. The public CI log prints what each one prints, so the list is closed. */
const ALLOWED_PARTS = [
  'echo "[sampler] $(date -u +%FT%TZ)"',
  'free -m',
  'df -h /',
  'ps -eo rss,comm --sort=-rss | head -5',
  'cat /proc/loadavg',
  'vmstat 1 2 | tail -n 3',
];
const run = (command) => spawnSync('bash', ['-c', command], { encoding: 'utf8', timeout: 25_000 });

test('the samplers this file judges are the two test lanes', () => {
  expect(samplers.map((s) => s.job).sort()).toEqual(['test-related', 'test-shard']);
});

test('each sampler loop prints /proc/loadavg and a vmstat, and keeps its memory, disk and process lines', () => {
  for (const { job, line } of samplers) {
    expect(line, `${job}: loadavg`).toMatch(/cat \/proc\/loadavg/);
    expect(line, `${job}: vmstat`).toMatch(/vmstat 1 2/);
    expect(line, `${job}: the lines it always had`).toMatch(/free -m; df -h \/; ps -eo rss,comm --sort=-rss \| head -5/);
  }
});

test('each sampler line holds only allowlisted parts (nothing else reaches the public log)', () => {
  for (const { job, line } of samplers) {
    for (const part of line.split('; ')) {
      expect(ALLOWED_PARTS, `${job}: part not in the allowlist: ${part}`).toContain(part);
    }
  }
});

test('the load commands run, and what they print is few lines, small, and numbers and column names only', () => {
  for (const { job, line } of samplers) {
    const r = run(loadPart(line));
    expect([r.status, r.stderr], job).toEqual([0, '']);
    // The kernel's load line, and vmstat's column header with the CPU split (us sy id wa st).
    expect(r.stdout, job).toMatch(/^\d+\.\d+ \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+$/m);
    expect(r.stdout, job).toMatch(/\br\s+b\s+swpd\s+free\s+buff\s+cache\s+si\s+so\s+bi\s+bo\s+in\s+cs\s+us\s+sy\s+id\s+wa\s+st\b/);
    const lines = r.stdout.trim().split('\n');
    expect(lines.length, `${job}: lines added`).toBeGreaterThanOrEqual(4);
    expect(lines.length, `${job}: lines added`).toBeLessThanOrEqual(6);
    expect(Buffer.byteLength(r.stdout), `${job}: bytes added`).toBeLessThanOrEqual(600);
    // No variable, path, user or process name: only digits, lower-case column names, dots, dashes, slashes and spaces.
    for (const l of lines) expect(l, `${job}: ${l}`).toMatch(/^[a-z0-9 ./-]*$/);
  }
}, 60_000);
