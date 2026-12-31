/**
 * #9853: the docs generators copy the Prisma `///` comments (amalit-docs `docs:entities`) and the GraphQL SDL
 * descriptions (amalit-docs `schema:export`, which reads the composition's typeDefs.ts and every part it imports) into
 * public pages. No private-tracker reference may sit in that text, whether or not its content is sensitive.
 *
 * The pin scans `prisma/schema.prisma` and every `typeDefs*.ts` under `src/`. A failure names the file and line only,
 * never the reference itself: the failure text is public too.
 *
 * The pattern is assembled from pieces, so this file is never a hit of its own scan (pinned below).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');

const HASH = '#';
/** A private-tracker reference: the internal tracker's prefix (bare or with the `hadron-` repo prefix), then a number. */
const PRIVATE_REF = new RegExp(`\\b${'inter' + 'nal'}${HASH}[0-9]+`);

/** `file:line` for every line of `text` that carries a private-tracker reference. Never the reference itself. */
function hitsIn(file: string, text: string): string[] {
  return text.split('\n').flatMap((line, i) => (PRIVATE_REF.test(line) ? [`${file}:${i + 1}`] : []));
}

function typeDefsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : typeDefsFiles(path);
    return /^typeDefs.*\.ts$/.test(entry.name) && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** The sources whose comment or description text the docs generators publish. */
function publishedSchemaSources(): string[] {
  return [join(repoRoot, 'prisma/schema.prisma'), ...typeDefsFiles(join(repoRoot, 'src'))];
}

describe('#9853: no private-tracker reference in the schema text the docs publish', () => {
  it('scans the Prisma schema and the SDL parts the docs generator reads', () => {
    const files = publishedSchemaSources().map((f) => relative(repoRoot, f));
    expect(files).toContain('prisma/schema.prisma');
    for (const part of [
      'src/composition/api/graphql/schema/typeDefs.ts',
      'src/shared/api/graphql/schema/typeDefs.ts',
      'src/modules/auth/api/graphql/schema/typeDefs.ts',
      'src/modules/core/api/graphql/schema/typeDefs.ts',
    ]) {
      expect(files).toContain(part);
    }
  });

  it('finds none in prisma/schema.prisma or any typeDefs*.ts (reported as file:line)', () => {
    const hits = publishedSchemaSources().flatMap((f) => hitsIn(relative(repoRoot, f), readFileSync(f, 'utf8')));
    expect(hits, `private-tracker references at:\n${hits.join('\n')}`).toEqual([]);
  });

  it('flags both spellings, and reports the line without the reference', () => {
    const bare = 'inter' + 'nal' + HASH + '12';
    const prefixed = 'hadron-' + bare;
    const hits = hitsIn('x.prisma', `/// ok\n/// see ${bare}: why\n/// and (${prefixed}) too`);
    expect(hits).toEqual(['x.prisma:2', 'x.prisma:3']);
    expect(hits.join('\n')).not.toMatch(/[0-9]{2}/);
  });

  it('does not flag a public reference', () => {
    const publicText = [
      '/// Background: amalit-server#8725.',
      '"""(hrn:node:hadronmemory.com:specs:cor:acl:010:01, hadron-server#6153, amalit-docs#1378)"""',
      '/// an internal note, #12 in a list; international#3 is not the tracker',
      `/// inter${'nal'}-only text with no number`,
    ].join('\n');
    expect(hitsIn('x.ts', publicText)).toEqual([]);
  });

  it('is not a hit of its own scan', () => {
    const self = fileURLToPath(import.meta.url);
    expect(hitsIn(relative(repoRoot, self), readFileSync(self, 'utf8'))).toEqual([]);
  });
});
