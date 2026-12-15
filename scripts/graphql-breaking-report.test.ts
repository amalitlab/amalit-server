import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
      'type Query { removed(arg: String): Old, changed(arg: String): String } type Old { field: String }',
      'type Query { changed(arg: String!): String }',
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/removed/i);
    expect(result.stdout).toMatch(/Old/);
    expect(result.stdout).toMatch(/arg/);
    expect(result.stdout).toMatch(/changed/i);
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
