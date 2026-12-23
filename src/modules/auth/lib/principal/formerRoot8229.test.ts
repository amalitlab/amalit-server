/**
 * hadron-server#8229 (cor:urn:030:01): a former organization root is reserved forever. The parsers read it as the current
 * root, so a principal minted under it could never be addressed: the mint and the availability probe refuse it as taken,
 * in any letter case, before the pool is read.
 */
import { describe, expect, it } from 'vitest';
import { RootNameTakenError, checkRootAvailable, mintPrincipal } from './mintPrincipal.js';

/** Spelled out, not imported: the pins must fail on a server without the rule for the reason they name. */
const OLD = 'hadronmemory.com';
/** A pool that must not be read: the refusal comes first. */
const untouchedPool = new Proxy({}, { get: () => { throw new Error('the principal pool was read'); } }) as never;

describe('#8229 a former root is never minted again', () => {
  it.each([OLD, OLD.toUpperCase()])('the probe answers taken for %s', async (name) => {
    await expect(checkRootAvailable(untouchedPool, name)).resolves.toBe('taken');
  });

  it('the mint refuses it as taken, for an organization and a user', async () => {
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name: OLD })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: OLD })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('the current root is not reserved', async () => {
    const pool = { principal: { findUnique: async () => null } } as never;
    await expect(checkRootAvailable(pool, 'us.amalit.ai')).resolves.toBe('free');
  });
});
