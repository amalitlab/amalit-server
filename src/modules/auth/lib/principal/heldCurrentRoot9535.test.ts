/**
 * amalit-server#9535 P3-4 (Rico, SECURITY delta on #8274): recording the root a former root is read as (`hadronmemory.com`
 * since amalit-server#9653) as a name the owner already holds (`held: true`, the backfill door) is refused like a claim.
 * Only the move script mints it (`forRootMove`): a former-root ref reads as that root, so a principal under it held by
 * anyone else would answer refs meant for the platform's organization (cor:urn:030:01). The code was right; this is the
 * missing pin.
 * The pool is never read: the refusal comes first.
 */
import { describe, expect, it } from 'vitest';
import { RootNameTakenError, mintPrincipal } from './mintPrincipal.js';

/** A pool that must not be read. */
const untouchedPool = new Proxy({}, { get: () => { throw new Error('the principal pool was read'); } }) as never;

describe('#9535 P3-4 a held record of the current root is refused', () => {
  it.each([
    ['org', 'hadronmemory.com'],
    ['user', 'hadronmemory.com'],
    ['org', 'HadronMemory.COM'],
    // The former root is refused too, under every policy.
    ['org', 'us.amalit.ai'],
    ['user', 'US.Amalit.AI'],
  ] as const)('%s %s with held: true is refused as taken', async (kind, name) => {
    await expect(mintPrincipal(untouchedPool, { kind, name, held: true })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});
