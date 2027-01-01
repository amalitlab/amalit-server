/**
 * hadron-server#8229, amalit-server#9653 (cor:urn:030:01): a former organization root (`us.amalit.ai`) is reserved forever.
 * The parsers read it as the root it stands for (`hadronmemory.com`), so a principal minted under it could never be
 * addressed: the mint and the availability probe refuse it as taken, in any letter case and under every policy (the move
 * script's `forRootMove` included), before the pool is read. The root itself is refused at every ordinary door too (the
 * change manager's condition on #9653): only `forRootMove` mints it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authNeeds } from '../../needs.js';
import { RootNameTakenError, checkRootAvailable, mintPrincipal } from './mintPrincipal.js';

/** Spelled out, not imported: the pins must fail on a server without the rule for the reason they name. */
const OLD = 'us.amalit.ai';
const ROOT = 'hadronmemory.com';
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

  // Security F1 on #8274: a former-root ref is read as the root, so nobody but the move may mint the root: on a server
  // without the organization, a principal under it would answer refs meant for another tenant's organization.
  it('the root is refused at the probe and the mint, for an organization and a user', async () => {
    await expect(checkRootAvailable(untouchedPool, ROOT)).resolves.toBe('taken');
    await expect(checkRootAvailable(untouchedPool, ROOT.toUpperCase())).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name: ROOT })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: ROOT })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  it('only the move mints the root (forRootMove), and never the former one', async () => {
    const created: string[] = [];
    const pool = { principal: { create: async ({ data }: { data: { name: string } }) => { created.push(data.name); return { id: 'p1' }; } } } as never;
    await expect(mintPrincipal(pool, { kind: 'org', name: ROOT, forRootMove: true })).resolves.toEqual({ id: 'p1' });
    expect(created).toEqual([ROOT]);
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name: OLD, forRootMove: true })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: OLD, forRootMove: true })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});

// #8928 made the reserved-word list mode-dependent: on a server that has joined a registry, the registry's list decides and
// RESERVED_ROOT_NAMES is not read. A former root must stay refused there too (the parsers still read it as the root),
// and so must the root outside the move. Red on the textual merge of #8928, which left the former roots only on that list.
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

  it('the probe and the mint still refuse the root outside the move', async () => {
    inRegistryMode();
    await expect(checkRootAvailable(untouchedPool, ROOT)).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: ROOT })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});
