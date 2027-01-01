/**
 * amalit-server#9839 item 3: the access number (`users.access_epoch`) has ONE writer, `endPersonAccessInAuth`, which raises it
 * by one under the account's row lock. A token is judged against the number, so a second writer (or a lowering) would revive
 * ended tokens. That, not a trigger on `users`, is what holds today (the weighing is in the issue's comment): this scan fails
 * when another source file writes the column, so a second writer is a decision made in review rather than a find later.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../..', import.meta.url));
const WRITER = 'modules/auth/lib/signIns/endAccess.ts';

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'generated') yield* sources(p); continue; }
    if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) yield p;
  }
}

describe('amalit-server#9839: users.access_epoch has one writer', () => {
  it('only endPersonAccessInAuth writes it, by raising it by one (and moving `updated_at`, #9839 item 4)', () => {
    const writers: string[] = [];
    for (const file of sources(SRC)) {
      const text = readFileSync(file, 'utf8');
      // raw SQL `SET access_epoch =`, or a Prisma write with the field in `data` (also `data: { accessEpoch: { increment … } }`)
      if (/access_epoch\s*=(?!=)/i.test(text.replace(/--.*$/gm, '')) || /data:\s*\{[^}]*\baccessEpoch\b/s.test(text)) writers.push(relative(SRC, file));
    }
    expect(writers).toEqual([WRITER]);
    expect(readFileSync(join(SRC, WRITER), 'utf8')).toMatch(/SET access_epoch = access_epoch \+ 1, updated_at = \$\{toNaiveUtc\(now\)\}::timestamp WHERE id = \$\{targetUserId\}/);
  });
});
