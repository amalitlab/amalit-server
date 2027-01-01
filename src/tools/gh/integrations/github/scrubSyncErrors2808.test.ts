/**
 * #2808 migration (QIF = B, Holger 2026-12-15; cor:api:260:01): every stored sync error that is not one of the server's
 * fixed texts is replaced with "A previous sync failed. Retry to see the current error.", as the 2026-10-01 scrub did.
 *
 * The keep-list is the exact texts the server writes with no variable part (the gate), plus `sync failed (internal)` with
 * its shape-checked code (#4731, the FIT's item 1(b)). A text that carries a loc, a count, a file name or a validator
 * message is replaced, typed or not. `sync_status` and every NULL stay as they are.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { OWNER_LIMIT_NO_NUMBER_MESSAGE } from '../../../../modules/auth/lib/ownerLimits/errors.js';
import { GitCommandError } from './execGit.js';
import { ENCRYPTED_GIT_SYNC_MESSAGE, ENCRYPTED_GIT_SYNC_UNAVAILABLE } from './encryptedGitSync.js';
import { INTERNAL_SYNC_FAILURE, SYNC_REFUSAL_TEXT } from './syncErrorText.js';
import { INVALID_ROOT_MEMORY_TEXT } from '../localFs/loadNodeFromFs.js';
import { EncryptedMemoryFenceError } from './mirrorCheckoutLock.js';
import { GitSyncRecoveryReviewRequired } from './syncGraphFromGithub.js';

const MIGRATION = new URL('../../../../../prisma/migrations/20261215235000_rescrub_git_sync_errors/migration.sql', import.meta.url);
const REPLACED = 'A previous sync failed. Retry to see the current error.';

/** Every text the server writes with no variable part, read from the constants the server writes them from. */
const kept = (): string[] => [
  INTERNAL_SYNC_FAILURE,
  `${INTERNAL_SYNC_FAILURE} (P1001)`,
  `${INTERNAL_SYNC_FAILURE} (ECONNREFUSED)`,
  `${INTERNAL_SYNC_FAILURE} (57P01)`,
  OWNER_LIMIT_NO_NUMBER_MESSAGE,
  new GitCommandError().message,
  ENCRYPTED_GIT_SYNC_MESSAGE,
  REPLACED,
  ...Object.values(SYNC_REFUSAL_TEXT),
  ...Object.values(INVALID_ROOT_MEMORY_TEXT),
  new EncryptedMemoryFenceError().message,
];

/** The texts the SQL keeps by exact match: `kept()` minus the code-suffixed ones, which the SQL keeps by shape (the regex). */
const exactKept = (): string[] => kept().filter((t) => !t.startsWith(`${INTERNAL_SYNC_FAILURE} (`));

/** The string literals of the migration's `NOT IN ( ... )` list, with its `--` comments dropped and `''` unescaped. */
const sqlKeepList = (): string[] => {
  const sql = readFileSync(MIGRATION, 'utf8');
  const list = /NOT IN \(([\s\S]*?)\n  \)/.exec(sql)?.[1];
  if (list === undefined) throw new Error('the migration has no NOT IN ( ... ) keep-list');
  const code = list.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
  return [...code.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replaceAll("''", "'"));
};

const replaced = [
  'connect ECONNREFUSED 10.9.8.7:5432',
  'could not open /srv/hadron/secret/key.pem',
  // Typed texts with a variable part are replaced too (the gate): a loc, a file, a source.
  'Git sync cannot import "a/b.md": name must be a non-empty string.',
  new GitSyncRecoveryReviewRequired(['a', 'b']).message,
  'Invalid memory source "x": expected a GitHub repository URL',
  // Look-alikes of the kept texts: a code that fails the shape, a suffix, a prefix.
  'sync failed (internal) (db-7.internal:5432)',
  'sync failed (internal) at 10.0.0.5',
  `sync failed (internal) (${'A'.repeat(33)})`,
  'host db-7: sync failed (internal) (P1001)',
  // Text after a valid code suffix (#6832 F1): only the closing `$` anchor rejects these.
  'sync failed (internal) (P1001) at 10.0.0.5',
  'sync failed (internal) (P1001)\nhost db-7:5432',
  'sync failed (internal) (P1001) ',
  ' sync failed (internal)',
  `${OWNER_LIMIT_NO_NUMBER_MESSAGE} (10/10)`,
];

let orgId: string;
const seed = async (syncError: string | null, syncStatus: 'OK' | 'ERROR' = 'ERROR') =>
  (await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `scrub2808:m${generateId()}`, name: 'm', class: 'knowledge', syncError, syncStatus } })).id;
const row = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: { syncError: true, syncStatus: true } });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'scrub2808', urn: 'scrub2808' } })).id;
});

describe('#2808 migration: replace stored sync errors that are not fixed texts', () => {
  it('the server writes the refusal texts the keep-list names (five typed at their throw sites)', () => {
    expect(Object.keys(SYNC_REFUSAL_TEXT).sort()).toEqual(
      ['defaultBranchUnresolved', 'readBranchChanged', 'readmeRenamed', 'readmeRootIdMissing', 'readmeSlugOccupied'],
    );
    expect(Object.keys(INVALID_ROOT_MEMORY_TEXT).sort())
      .toEqual(['moreThanOneRoot', 'singleAtomSlug', 'slugOccupiedByFile']);
  });

  it('the SQL keep-list is exactly the server constants: no literal missing, none extra, none hard-coded (#6832 F2, F4)', () => {
    expect(ENCRYPTED_GIT_SYNC_UNAVAILABLE).toBe(new EncryptedMemoryFenceError().message);
    expect(sqlKeepList().sort()).toEqual([...new Set(exactKept())].sort());
    expect(sqlKeepList()).toHaveLength(new Set(sqlKeepList()).size); // no duplicate literal either
  });

  it('replaces raw and variable texts, keeps fixed texts and NULL, and leaves sync_status alone', async () => {
    const keptIds = await Promise.all(kept().map(async (t) => [t, await seed(t)] as const));
    const replacedIds = await Promise.all(replaced.map(async (t) => [t, await seed(t)] as const));
    const nullId = await seed(null, 'OK');
    const okWithText = await seed('connect ECONNREFUSED 10.9.8.7:5432', 'OK');

    await db.$executeRawUnsafe(readFileSync(MIGRATION, 'utf8'));

    for (const [t, id] of keptIds) expect(await row(id), t).toEqual({ syncError: t, syncStatus: 'ERROR' });
    for (const [t, id] of replacedIds) expect(await row(id), t).toEqual({ syncError: REPLACED, syncStatus: 'ERROR' });
    expect(await row(nullId)).toEqual({ syncError: null, syncStatus: 'OK' });
    expect(await row(okWithText)).toEqual({ syncError: REPLACED, syncStatus: 'OK' });
  });

  it('is idempotent: a second run changes nothing', async () => {
    const id = await seed('connect ECONNREFUSED 10.9.8.7:5432');
    const sql = readFileSync(MIGRATION, 'utf8');
    await db.$executeRawUnsafe(sql);
    const once = await row(id);
    await db.$executeRawUnsafe(sql);
    expect(await row(id)).toEqual(once);
  });
});
