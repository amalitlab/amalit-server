/**
 * #6101 set up the horizon gate (an instance-wide advisory lock) and pinned it here; #8569 retired the gate, because
 * the horizon is now this database's and a long transaction in another database no longer holds it. What stays is
 * the scan: every file that waits on the horizon sets the horizon timeout (`useTeamEventHorizonTimeout`, #4316).
 * The pin that the gate does not come back is in resolvers.teamEventHorizonPerDatabase8569.test.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('#6101 every file that waits on the horizon sets the horizon timeout', () => {
  const root = join(import.meta.dirname, '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.test.ts')) files.push(path);
    }
  };
  walk(root);
  /**
   * A guard rail, not a proof: it reads source text, so it sees only the three helpers' names (a mention in a comment
   * would satisfy it). Stub clients and a zero budget: teamEventHorizon5165 never waits on the instance's horizon.
   * eventTaskAppMatch4202 bounds its own wait and gives each test that waits its own timeout (FEED_TIMEOUT_MS, #4315).
   */
  const EXEMPT = new Set(['shared/test/teamEventHorizon5165.test.ts', 'shared/test/teamEventHorizonGate6101.test.ts', 'shared/test/teamEventHorizonCapture6697.test.ts', 'modules/proj/lib/agentTasks/eventTaskAppMatch4202.test.ts']);
  const read = (path: string) => readFileSync(path, 'utf8');
  const waits = (text: string) => /\b(settleTeamEventHorizon|settledTeamEventQueries|checkedTeamEventRead)\(/.test(text); // #8569: the checked read waits too

  /** About 28 at #6101; a floor well under that, so a broken scan (no files read) fails here rather than passing. */
  const AT_LEAST_HORIZON_FILES = 20;
  it('finds the horizon files (the scan is not empty)', () => {
    expect(files.filter((f) => waits(read(f))).length).toBeGreaterThan(AT_LEAST_HORIZON_FILES);
  });

  it('calls useTeamEventHorizonTimeout() in each of them', () => {
    const missing = files
      .filter((f) => !EXEMPT.has(relative(root, f)))
      .filter((f) => { const t = read(f); return waits(t) && !/\buseTeamEventHorizonTimeout\(\)/.test(t); })
      .map((f) => relative(root, f));
    expect(missing).toEqual([]);
  });
});
