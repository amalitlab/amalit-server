/**
 * #9797: the two texts that name the variable scopes of an edge condition (the GraphQL SDL description of
 * `condition` and the Prisma `///` comment on `Edge.condition`, which the generated Data Model reference quotes) said
 * four scopes after #6332 made them eight. Every entry of `VALID_SCOPE_PREFIXES` must appear in both, so the next scope
 * added cannot leave a text behind.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VALID_SCOPE_PREFIXES } from './operators.js';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

/** The text from `start` to the first `end` after it, with the comment decoration and line breaks folded to single spaces. */
function passage(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from, `${start} not found`).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from);
  expect(to, `${end} not found after ${start}`).toBeGreaterThan(from);
  return source.slice(from, to).replace(/\s*\n\s*(\/\/\/)?\s*/g, ' ');
}

const sdl = passage(read('../../api/graphql/schema/typeDefs.ts'), 'JSONLogic gating expression. Null = always fires.', 'See hadron-docs');
const prisma = passage(read('../../../../../prisma/schema.prisma'), 'JSONLogic gating expression evaluated by the shared', 'Spec:');

describe('#9797 the edge-condition scope texts name every valid scope', () => {
  it.each([['the SDL description', sdl], ['the Prisma comment', prisma]])('%s names every VALID_SCOPE_PREFIXES entry', (_name, text) => {
    const missing = VALID_SCOPE_PREFIXES.filter(prefix => !text.includes(`${prefix}*`));
    expect(missing).toEqual([]);
  });

  it.each([['the SDL description', sdl], ['the Prisma comment', prisma]])('%s counts the scopes and says the builtins are not one more', (_name, text) => {
    expect(VALID_SCOPE_PREFIXES).toHaveLength(8);
    expect(text).toContain('EIGHT variable scopes');
    expect(text).toContain('not a ninth scope');
  });
});
