/**
 * amalit-server#9610 (follow-ups of #9583, no behaviour change): the documented dry run is `pnpm -s tsx ...`, because a bare
 * `pnpm tsx` prints its banner (`Already up to date`, `Done in ...`) to stdout ahead of the JSON and `--expect` then stops on a
 * parse error; the exit code ignores `lossyJson` rows (4 means nodes or edges skipped); `applyReport` has a named return type;
 * the runbook says never to paste `--apply` / `--resume` output into CI logs or public places.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../src/shared/test/helpers.js';
import * as mod from './moveOrgRoot.js';
import { type ApplyReport, type ApplyResult, applyExitCode, applyReport, expectedOf, planMove, readExpected } from './moveOrgRoot.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = 'scripts/rename/move-org-root.ts';
const RUNBOOK = 'docs/runbooks/move-org-root.md';
const OLD = 'hadronmemory.com';

describe('#9610 (1) the documented dry run round-trips through readExpected', () => {
  beforeEach(async () => {
    await cleanDb(db);
    const { org, graph } = await createDbOrgAndGraph(db, { orgName: OLD, graphName: 'dev' });
    const principal = await db.principal.create({ data: { name: OLD, kind: 'org' } });
    await db.organization.update({ where: { id: org.id }, data: { principalId: principal.id } });
    await createDbNode(db, { memoryId: graph.id, loc: 'notes:a', name: 'A', content: `See hrn:node:${OLD}:dev:notes:b.` });
  });

  it('the header and the runbook name `pnpm -s tsx` and never the bare `pnpm tsx` (a banner on stdout)', () => {
    for (const file of [SCRIPT, RUNBOOK]) {
      const text = readFileSync(`${repo}${file}`, 'utf8');
      expect(text, file).toContain('pnpm -s tsx scripts/rename/move-org-root.ts');
      expect(text, file).not.toMatch(/pnpm tsx scripts\//);
    }
  });

  it('the invocation the header documents prints the report alone: stdout parses, and is the plan --expect compares', () => {
    const header = readFileSync(`${repo}${SCRIPT}`, 'utf8').split('\n').find((l) => l.includes('> plan.json'))!;
    const command = header.replace(/^\s*\*\s*/, '').split('>')[0]!.trim().split(/\s+/); // pnpm -s tsx scripts/rename/move-org-root.ts
    expect(command.slice(0, 3)).toEqual(['pnpm', '-s', 'tsx']);
    const run = spawnSync(command[0]!, command.slice(1), { cwd: repo, encoding: 'utf8', env: process.env, timeout: 120_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trimStart().startsWith('{'), 'stdout holds nothing before the JSON').toBe(true);
    return planMove(db, { residue: true }).then((plan) => {
      expect(readExpected(run.stdout)).toEqual(expectedOf(plan));
    });
    // A real `pnpm -s tsx` start (cold transpile, a database connection): far over vitest's 5 s default on a CI runner.
  }, 120_000);
});

describe('#9610 (2) the exit code ignores lossyJson rows; 4 means nodes or edges skipped', () => {
  const done = (over: Partial<ApplyResult>, lossy = 0): ApplyResult => ({
    plan: { lossyJson: Array.from({ length: lossy }, (_, i) => ({ table: 'nodes', id: `n${i}`, memoryId: 'm', loc: 'a' })) } as ApplyResult['plan'],
    nodesWritten: 5, nodesSkipped: 0, edgesWritten: 5, edgesSkipped: 0, ...over,
  });
  it('lossyJson rows alone leave the exit code 0', () => {
    expect(applyExitCode(done({}, 3))).toBe(0);
  });
  it('a skipped node, a skipped edge, or both is 4', () => {
    expect(applyExitCode(done({ nodesSkipped: 1 }))).toBe(4);
    expect(applyExitCode(done({ edgesSkipped: 1 }))).toBe(4);
    expect(applyExitCode(done({ nodesSkipped: 2, edgesSkipped: 2 }, 3))).toBe(4);
  });
  it('nothing skipped and nothing lossy is 0', () => {
    expect(applyExitCode(done({}))).toBe(0);
  });
  it('the script uses it (the decision lives in one place)', () => {
    expect(readFileSync(`${repo}${SCRIPT}`, 'utf8')).toContain('applyExitCode(done)');
    expect(typeof mod.applyExitCode).toBe('function');
  });
});

describe('#9610 (3) applyReport has an explicit return type', () => {
  it('returns ApplyReport', () => {
    expectTypeOf(applyReport).returns.toEqualTypeOf<ApplyReport>();
  });
});

describe('#9610 (4) the runbook keeps apply output out of public places', () => {
  it('says never to paste --apply or --resume output into CI logs, an issue or a PR', () => {
    const text = readFileSync(`${repo}${RUNBOOK}`, 'utf8');
    expect(text).toMatch(/never paste[^\n]*`--apply`[^\n]*`--resume`[^\n]*CI log/i);
    expect(text).toContain('lossyJson');
  });
});
