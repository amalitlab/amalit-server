/**
 * amalit-server#9392 (LOCAL F7 on #9298, #9262): what `scripts/db/upsert-actions.ts` does when it must record a refusal and cannot. The
 * refused file is how docker-start.sh learns which action and field to print; if the write to it fails, the step is still a refusal
 * (exit 3, the action and field on its own log lines), it says so with one fixed line, and it never throws or prints the path.
 *
 * The refusal is made from the code side: the stored table is in step, the list handed to `main` carries one changed definition, so no
 * stored row is touched.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { PLATFORM_ACTIONS, upsertPlatformActions, type ActionDefinition } from '../../src/modules/platform/lib/grants/actions.js';
import { main } from './upsert-actions.js';

const dir = mkdtempSync(join(tmpdir(), 'upsert-refused-'));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); });

const target = PLATFORM_ACTIONS.find((a) => a.name === 'workers.staff')!;
const changed: readonly ActionDefinition[] = PLATFORM_ACTIONS.map((a) => (a === target ? { ...a, summaryTemplate: `${a.summaryTemplate} (a new wording)` } : a));
const run = async (env: NodeJS.ProcessEnv) => {
  const lines: string[] = [];
  const code = await main({ DATABASE_URL: process.env.DATABASE_URL, ...env }, (l) => lines.push(l), changed);
  return { code, lines };
};

describe('#9392 a refusal whose file cannot be written', () => {
  it('a writable refused file: exit 3, one `<action> <field>` line in it', async () => {
    const file = join(dir, 'ok');
    const { code, lines } = await run({ ACTIONS_REFUSED_FILE: file });
    expect(code).toBe(3);
    expect(lines).toEqual(['db.actions_upsert.refused action=workers.staff field=summaryTemplate']);
    expect(readFileSync(file, 'utf8')).toBe('workers.staff summaryTemplate\n');
  });

  it('an unwritable refused file (its directory does not exist): still exit 3, the refusal line, then the fixed refused_file_failed line, and no path', async () => {
    const file = join(dir, 'missing-directory', 'refused');
    const { code, lines } = await run({ ACTIONS_REFUSED_FILE: file });
    expect(code).toBe(3);
    expect(lines).toEqual([
      'db.actions_upsert.refused action=workers.staff field=summaryTemplate',
      'db.actions_upsert.refused_file_failed',
    ]);
    expect(lines.join('\n')).not.toContain(dir);
  });

  it('no refused file named: exit 3 and the refusal line only', async () => {
    const { code, lines } = await run({});
    expect(code).toBe(3);
    expect(lines).toEqual(['db.actions_upsert.refused action=workers.staff field=summaryTemplate']);
  });
});
