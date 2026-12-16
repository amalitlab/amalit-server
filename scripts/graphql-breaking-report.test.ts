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
    const job = workflow.jobs['graphql-breaking-report'];
    expect(job.permissions).toBeUndefined();
    const strings = (value: unknown): string => {
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.map(strings).join('\n');
      if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => `${key}\n${strings(item)}`).join('\n');
      return '';
    };
    expect(strings(job.steps)).not.toMatch(/\bsecrets\b|\bgithub\s*(?:\.\s*token\b|\[\s*['"]token['"]\s*\])/i);
    const steps = job.steps;
    for (const step of steps.filter((s: { uses?: string }) => s.uses?.startsWith('actions/checkout@'))) {
      expect(step.with['persist-credentials']).toBe(false);
    }
    for (const id of ['export_base', 'export_head']) {
      const step = steps.find((s: { id?: string }) => s.id === id);
      expect(step.run).toContain('./node_modules/.bin/tsx scripts/export-graphql-sdl.mjs');
      expect(step['continue-on-error']).toBe(true);
    }
    const summary = steps.find((s: { name?: string }) => s.name === 'Publish advisory summary');
    expect(summary.if).toBe('always()');
    const dir = mkdtempSync(join(tmpdir(), 'graphql-summary-'));
    try {
      const output = join(dir, 'summary');
      mkdirSync(join(dir, 'head'));
      for (const [base, head] of [['failure', 'success'], ['skipped', 'success'], ['success', 'success']]) {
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


describe('the workflow selects the PR merge base', () => {
  it('does not report a base-only addition as a removal when branches diverge', async () => {
    const { readFileSync } = await import('node:fs');
    const { parse } = await import('yaml');
    const workflow = parse(readFileSync('.github/workflows/graphql-breaking-report.yml', 'utf8'));
    const steps = workflow.jobs['graphql-breaking-report'].steps;
    const resolution = steps.find((s: { id?: string }) => s.id === 'merge_base');
    expect(resolution).toBeDefined();
    expect(resolution['continue-on-error']).toBe(true);
    for (const step of steps.filter((s: { uses?: string }) => s.uses?.startsWith('actions/checkout@'))) {
      expect(step.with['fetch-depth']).toBe(0);
    }
    const dir = mkdtempSync(join(tmpdir(), 'graphql-merge-base-'));
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
    const git = (cwd: string, ...args: string[]) => {
      const p = spawnSync('git', args, { cwd, encoding: 'utf8', env });
      if (p.status !== 0) throw new Error(p.stderr);
      return p.stdout.trim();
    };
    try {
      const root = join(dir, 'root');
      mkdirSync(root);
      git(root, 'init', '-q');
      writeFileSync(join(root, 'schema.graphql'), 'type Query { a: String }');
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'common');
      const common = git(root, 'rev-parse', 'HEAD');
      git(dir, 'clone', '-q', root, 'base');
      git(dir, 'clone', '-q', root, 'head');
      const base = join(dir, 'base');
      const head = join(dir, 'head');
      writeFileSync(join(base, 'schema.graphql'), 'type Query { a: String, addedOnBase: String }');
      git(base, 'commit', '-qam', 'base addition');
      writeFileSync(join(head, 'schema.graphql'), 'type Query { a: String, addedOnHead: String }');
      git(head, 'commit', '-qam', 'head addition');
      const p = spawnSync('bash', ['-e', '-c', resolution.run], {
        cwd: dir, encoding: 'utf8', env: { ...env, BASE_SHA: git(base, 'rev-parse', 'HEAD'), HEAD_SHA: git(head, 'rev-parse', 'HEAD') },
      });
      expect(p.status, p.stderr).toBe(0);
      const diff = report(readFileSync(join(base, 'schema.graphql'), 'utf8'), readFileSync(join(head, 'schema.graphql'), 'utf8'));
      expect(diff.status).toBe(0);
      expect(diff.stdout).toMatch(/no breaking changes/i);
      expect(git(base, 'rev-parse', 'HEAD')).toBe(common);
      const removal = report(readFileSync(join(base, 'schema.graphql'), 'utf8'), 'type Query { addedOnHead: String }');
      expect(removal.status).toBe(0);
      expect(removal.stdout).toMatch(/Query\.a was removed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
