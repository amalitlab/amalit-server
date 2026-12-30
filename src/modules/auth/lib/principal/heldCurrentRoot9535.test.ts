/**
 * amalit-server#9535 P3-4 (Rico, SECURITY delta on #8274): recording the current root of an org-root move (`us.amalit.ai`)
 * as a name the owner already holds (`held: true`, the backfill door) is refused like a claim. Only the move script mints
 * it (`forRootMove`): before the move a former-root ref reads as the current root, so a principal under it held by anyone
 * else would answer refs meant for the moved organization (cor:urn:030:01). The code was right; this is the missing pin.
 * The pool is never read: the refusal comes first.
 */
import { describe, expect, it } from 'vitest';
import { RootNameTakenError, mintPrincipal } from './mintPrincipal.js';

/** A pool that must not be read. */
const untouchedPool = new Proxy({}, { get: () => { throw new Error('the principal pool was read'); } }) as never;

describe('#9535 P3-4 a held record of the current root is refused', () => {
  it.each([
    ['org', 'us.amalit.ai'],
    ['user', 'us.amalit.ai'],
    ['org', 'US.Amalit.AI'],
  ] as const)('%s %s with held: true is refused as taken', async (kind, name) => {
    await expect(mintPrincipal(untouchedPool, { kind, name, held: true })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});
