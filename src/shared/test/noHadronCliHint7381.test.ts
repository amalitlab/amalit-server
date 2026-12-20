/**
 * #7381: amalit-cli v2.0.0 renamed the binary `hadron` to `amalit` with no alias, so a hint that tells a person or an
 * agent to run `hadron <command>` names a binary that is not installed. This holds the rewrite: no source file under
 * `src/` may quote a `hadron <subcommand>`. The files below keep the old text on purpose:
 * the legacy skill-export line the parser still reads, and the tests that pin it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..');
const SUBCOMMANDS = 'team|node|auth|spec|agent|session|skill|login|init|upgrade|orca|coding|task|mcp|access|api|edge|secret|question|org';
const CLI_HINT = new RegExp(`(?<![/\\w\\[.-])hadron (${SUBCOMMANDS})\\b`);
const KEEPS = new Set([
  'modules/platform/lib/skilldoc/render.ts', // the legacy line a pre-rename skill file carries
  'modules/platform/lib/skilldoc/header7381.test.ts',
  'modules/platform/lib/runner/tools/webPollTools.ts', // "hadron secret store" names the product's store, not a CLI command (#7381 blind P3-4)
  'modules/platform/api/slackEvents.ts', // `/hadron find`, a Slack slash command, not the CLI
  'shared/test/noHadronCliHint7381.test.ts',
]);

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (p.endsWith('.ts')) yield p;
  }
}

describe('#7381 no source quotes the retired hadron CLI command', () => {
  it('finds no `hadron <subcommand>` under src/ apart from the kept legacy text', () => {
    const hits: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(sep).join('/');
      if (KEEPS.has(rel)) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (CLI_HINT.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it('the pattern catches a hint (positive control)', () => {
    expect(CLI_HINT.test('run `hadron team session start`')).toBe(true);
    expect(CLI_HINT.test('[hadron chat] 1 for Kit')).toBe(false);
    expect(CLI_HINT.test('https://hadron memory.com')).toBe(false);
  });
});
