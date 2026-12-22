import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * #1880 (S3): many doors, most of them MCP tools, build their caller field by field from the request's principal. A copy
 * that leaves out `workerCredential` turns a worker's credential back into its holder for every rule behind that door. So
 * each hand-built copy names the field, and a new copy without it fails here.
 */
const ROOT = join(import.meta.dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'test' || e.name === 'node_modules' ? [] : sources(path);
    return /\.ts$/.test(e.name) && !/\.(test|fixture)\.ts$/.test(e.name) ? [path] : [];
  });
}

/** The object literal around `at`, by brace count. */
function literalAround(text: string, at: number): string {
  let depth = 0;
  let from = at;
  for (; from > 0; from--) {
    if (text[from] === '}') depth++;
    else if (text[from] === '{' && depth-- === 0) break;
  }
  depth = 0;
  let to = from;
  for (; to < text.length; to++) {
    if (text[to] === '{') depth++;
    else if (text[to] === '}' && --depth === 0) break;
  }
  return text.slice(from, to + 1);
}

/** Every literal that copies the principal `auth`: its user beside its roles, sign-in or impersonation. */
function copies(text: string): Array<{ line: number; literal: string }> {
  return [...text.matchAll(/\buserId: auth\.userId\b/g)]
    .map((m) => ({ line: text.slice(0, m.index).split('\n').length, literal: literalAround(text, m.index) }))
    .filter(({ literal }) => /\b(roles|impersonation|signInId): auth\./.test(literal));
}

describe('a hand-built copy of the principal keeps the worker credential (#1880)', () => {
  it('finds a copy without it', () => {
    expect(copies('const ctx = { db, userId: auth.userId, roles: auth.roles };')).toHaveLength(1);
    expect(copies('log({ userId: auth.userId, sid });')).toHaveLength(0);
  });

  it('every copy in the source names it', () => {
    const all = sources(ROOT).flatMap((file) => copies(readFileSync(file, 'utf8')).map((c) => ({ file: file.slice(ROOT.length + 1), ...c })));
    expect(all.length).toBeGreaterThan(40);
    expect(all.filter((c) => !/\bworkerCredential: auth\.workerCredential\b/.test(c.literal)).map((c) => `${c.file}:${c.line}`)).toEqual([]);
  });
});
