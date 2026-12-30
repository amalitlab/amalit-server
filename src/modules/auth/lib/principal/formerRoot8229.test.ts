/**
 * hadron-server#8229 (cor:urn:030:01): a former organization root is reserved forever. The parsers read it as the current
 * root, so a principal minted under it could never be addressed: the mint and the availability probe refuse it as taken,
 * in any letter case, before the pool is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authNeeds } from '../../needs.js';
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

// #8928 made the reserved-word list mode-dependent: on a server that has joined a registry, the registry's list decides and
// RESERVED_ROOT_NAMES is not read. A former root must stay refused there too (the parsers still read it as the current root),
// and so must the current root outside the move. Red on the textual merge of #8928, which left the former roots only on that list.
describe('#8229 on a server that has joined a registry', () => {
  afterEach(() => vi.restoreAllMocks());
  const inRegistryMode = () => {
    const use = authNeeds.use.bind(authNeeds);
    vi.spyOn(authNeeds, 'use').mockImplementation(((slot: string) => (slot === 'registryMode' ? () => 'registry' : use(slot as never))) as never);
    expect(authNeeds.use('registryMode')()).toBe('registry');
  };

  it.each([OLD, OLD.toUpperCase()])('the probe and the mint still refuse the former root %s', async (name) => {
    inRegistryMode();
    await expect(checkRootAvailable(untouchedPool, name)).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name, forRootMove: true })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('the probe and the mint still refuse the current root outside the move', async () => {
    inRegistryMode();
    await expect(checkRootAvailable(untouchedPool, 'us.amalit.ai')).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: 'us.amalit.ai' })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});
