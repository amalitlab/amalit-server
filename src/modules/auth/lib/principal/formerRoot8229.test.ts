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

  // Security F1 on #8274: before the move, a former-root ref is read as the current root, so nobody but the move may
  // mint the current root: a principal under it would answer refs meant for another tenant's organization.
  it('the current root is refused at the probe and the mint, for an organization and a user', async () => {
    await expect(checkRootAvailable(untouchedPool, 'us.amalit.ai')).resolves.toBe('taken');
    await expect(checkRootAvailable(untouchedPool, 'US.AMALIT.AI')).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name: 'us.amalit.ai' })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: 'us.amalit.ai' })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('only the move mints the current root (forRootMove), and never the former one', async () => {
    const created: string[] = [];
    const pool = { principal: { create: async ({ data }: { data: { name: string } }) => { created.push(data.name); return { id: 'p1' }; } } } as never;
    await expect(mintPrincipal(pool, { kind: 'org', name: 'us.amalit.ai', forRootMove: true })).resolves.toEqual({ id: 'p1' });
    expect(created).toEqual(['us.amalit.ai']);
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name: OLD, forRootMove: true })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});
