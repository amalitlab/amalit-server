/**
 * #6044: scripts/merge-train.md states the merge-train operator contract. The facts it quotes from the code (the
 * command lines, the scratch limits, the receipt files, the blocked window, the DROP reasons) are pinned here, so a
 * change to the code that leaves the document behind fails.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs module
import * as train from './merge-train.mjs';
// @ts-expect-error plain .mjs module
import { TEST_STATE_FILE } from './merge-train-test.mjs';
// @ts-expect-error plain .mjs module
import { PUSH_STATE_FILE } from './merge-train-push.mjs';

const doc = readFileSync(new URL('./merge-train.md', import.meta.url), 'utf8');
const commandBlock = (() => {
  const m = /## The commands\n\n```\n([\s\S]*?)\n```/.exec(doc);
  if (!m) throw new Error('scripts/merge-train.md has no command block under "## The commands"');
  return m[1].split('\n');
})();
/** A usage line, with the TMPDIR prefix and optional parts removed, as a sequence of words. */
const words = (line: string) => line.replace(/^\s*(historical:\s*)?/, '').replace(/^TMPDIR=<[^>]*> /, '').trim().split(/\s+/);

describe('#6044 merge-train operator document', () => {
  it('lists every command USAGE lists, with the same arguments', () => {
    const usage = (train.USAGE as string).replace(/^usage: /, '').split('\n').map((l) => l.trim());
    const expected = usage.map((l) => (l.startsWith('historical: build') ? l.replace('historical: build', 'node scripts/merge-train.mjs build') : l));
    for (const line of expected) {
      const want = words(line);
      const found = commandBlock.some((d) => {
        const got = words(d);
        // The document may add options USAGE folds into the line above ([--json] on the historical form); every word of
        // USAGE must appear, in order.
        let i = 0;
        for (const w of got) if (w === want[i]) i++;
        return got[0] === want[0] && got[2] === want[2] && i === want.length;
      });
      expect(found, `no command line in scripts/merge-train.md matches: ${line}`).toBe(true);
    }
    expect(commandBlock.length).toBe(expected.length);
  });

  it('states the scratch limits the code enforces', () => {
    expect(doc).toContain(`longer than ${train.TMPDIR_MAX_BYTES} bytes`);
    expect(doc).toContain(`at most ${train.SOCKET_PATH_MAX_BYTES} bytes`);
    expect(doc).toContain(`The ${train.TMPDIR_MAX_BYTES} leaves room for`);
  });

  it('names the receipt files and the lock the scripts write', () => {
    for (const f of [train.BUILD_STATE_FILE, TEST_STATE_FILE, PUSH_STATE_FILE, 'merge-train-test.lock']) expect(doc).toContain(`\`${f}\``);
  });

  it('states the blocked push window and the train cap', () => {
    expect(doc).toContain(`UTC :${train.BLOCKED_WINDOW.fromMinute} to :${train.BLOCKED_WINDOW.toMinute}`);
    expect(doc).toContain(`at most ${train.TRAIN_CAP})`);
  });

  it('documents every DROP reason at its definition', () => {
    const src = readFileSync(new URL('./merge-train.mjs', import.meta.url), 'utf8');
    const block = /export const DROP = Object\.freeze\(\{\n([\s\S]*?)\n\}\);/.exec(src)?.[1] ?? '';
    for (const key of Object.keys(train.DROP)) {
      expect(new RegExp(`\\*/\\n\\s*${key}: '${key}',`).test(block), `DROP.${key} has no JSDoc`).toBe(true);
    }
  });
});
