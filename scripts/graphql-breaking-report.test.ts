import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchema } from 'graphql';

function report(base: string, head: string) {
  const dir = mkdtempSync(join(tmpdir(), 'graphql-breaking-'));
  try {
    const before = join(dir, 'base.graphql');
    const after = join(dir, 'head.graphql');
    writeFileSync(before, base);
    writeFileSync(after, head);
    return spawnSync(process.execPath, ['scripts/graphql-breaking-report.mjs', before, after], { encoding: 'utf8' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('GraphQL breaking change report (#579)', () => {
  it('lists removed types, fields and arguments and tightened nullable inputs without failing', () => {
    const result = report(
      'type Query { removed(arg: String): Old, changed(arg: String): String, kept(gone: String): String, tightened: String, nested: [String]! } type Old { field: String }',
      'type Query { changed(arg: String!): String, kept: String, tightened: String!, nested: [String!] }',
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/removed/i);
    expect(result.stdout).toMatch(/Old/);
    expect(result.stdout).toMatch(/arg/);
    expect(result.stdout).toMatch(/changed/i);
    expect(result.stdout).toMatch(/gone/i);
    expect(result.stdout).toMatch(/tightened/i);
    expect(result.stdout).toMatch(/nested output tightened/i);
  });
  it('reports a clean schema without failing', () => {
    const result = report('type Query { a: String }', 'type Query { a: String, b: Int }');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/no breaking changes/i);
  });
  it('reports a schema comparison error without failing', () => {
    const result = report('type Query { a: String }', 'not SDL');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/could not compare/i);
  });
});

describe('advisory workflow (#579)', () => {
  it('exports parseable SDL with no package-manager preamble', () => {
    const result = spawnSync('./node_modules/.bin/tsx', ['scripts/export-graphql-sdl.mjs'], { encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
    expect(result.status).toBe(0);
    expect(() => buildSchema(result.stdout)).not.toThrow();
  });
  it('uses a read-only pull_request context and reports failures to the summary', async () => {
    const { readFileSync } = await import('node:fs');
    const { parse } = await import('yaml');
    const workflow = parse(readFileSync('.github/workflows/graphql-breaking-report.yml', 'utf8'));
    expect(Object.keys(workflow.on)).toEqual(['pull_request']);
    expect(workflow.on.pull_request.types).toContain('edited');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const steps = workflow.jobs['graphql-breaking-report'].steps;
    for (const step of steps.filter((s: { uses?: string }) => s.uses?.startsWith('actions/checkout@'))) {
      expect(step.with['persist-credentials']).toBe(false);
    }
    for (const id of ['export_base', 'export_head']) {
      expect(steps.find((s: { id?: string }) => s.id === id).run).toContain('./node_modules/.bin/tsx scripts/export-graphql-sdl.mjs');
    }
    const summary = steps.find((s: { name?: string }) => s.name === 'Publish advisory summary');
    expect(summary.if).toBe('always()');
    const dir = mkdtempSync(join(tmpdir(), 'graphql-summary-'));
    try {
      const output = join(dir, 'summary');
      mkdirSync(join(dir, 'head'));
      for (const [base, head] of [['failure', 'success'], ['success', 'success']]) {
        // Missing head script simulates a diff tool that cannot even start.
        const result = spawnSync('bash', ['-e', '-c', summary.run], {
          cwd: dir, encoding: 'utf8', env: { ...process.env, BASE_OUTCOME: base, HEAD_OUTCOME: head, GITHUB_STEP_SUMMARY: output, RUNNER_TEMP: dir },
        });
        expect(result.status).toBe(0);
      }
      const text = readFileSync(output, 'utf8');
      expect(text).toMatch(/could not export/i);
      expect(text).toMatch(/could not compare/i);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
