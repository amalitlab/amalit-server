/**
 * hadron-server#8229, amalit-server#9653 (cor:urn:030:01): a former organization root (`us.amalit.ai`) is reserved forever.
 * The parsers read it as the root it stands for (`hadronmemory.com`), so a principal minted under it could never be
 * addressed: the mint and the availability probe refuse it as taken, in any letter case and under every policy, before the
 * pool is read. The root itself is refused at every door too (the change manager's condition on #9653); no option lifts
 * that since amalit-server#9938 deleted the move script and its mint mode.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authNeeds } from '../../needs.js';
import { RootNameTakenError, checkRootAvailable, mintPrincipal, mintTemporaryPrincipal } from './mintPrincipal.js';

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

  // Security F1 on #8274: a former-root ref is read as the root, so nobody may mint the root: on a server
  // without the organization, a principal under it would answer refs meant for another tenant's organization.
  it('the root is refused at the probe and the mint, for an organization and a user', async () => {
    await expect(checkRootAvailable(untouchedPool, ROOT)).resolves.toBe('taken');
    await expect(checkRootAvailable(untouchedPool, ROOT.toUpperCase())).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'org', name: ROOT })).rejects.toBeInstanceOf(RootNameTakenError);
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: ROOT })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  // amalit-server#10053: the temporary-handle seam refuses the former root and the current root with RootNameTakenError (the name is taken), not the missing-prefix error.
  it.each([OLD, OLD.toUpperCase(), ROOT])('the temporary-handle mint refuses %s as taken', async (name) => {
    await expect(mintTemporaryPrincipal(untouchedPool, { kind: 'user', name })).rejects.toBeInstanceOf(RootNameTakenError);
  });

  // amalit-server#9938: the move script is gone, and its mint mode with it: a plain mint of the root is refused. (#10145, as the gate
  // ruled: the option the move mode took, `forRootMove`, is not passed any more, as main no longer has it; the guard is that the
  // ordinary mint of the root is refused.)
  it('the move mode is gone: an organization mint of the root is refused', async () => {
    const opts = { kind: 'org' as const, name: ROOT };
    await expect(mintPrincipal(untouchedPool, opts)).rejects.toBeInstanceOf(RootNameTakenError);
  });
});

// #8928 made the reserved-word list mode-dependent: on a server that has joined a registry, the registry's list decides and
// RESERVED_ROOT_NAMES is not read. A former root must stay refused there too (the parsers still read it as the root),
// and so must the root it is read as. Red on the textual merge of #8928, which left the former roots only on that list.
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
  });

  it('the probe and the mint still refuse the root', async () => {
    inRegistryMode();
    await expect(checkRootAvailable(untouchedPool, ROOT)).resolves.toBe('taken');
    await expect(mintPrincipal(untouchedPool, { kind: 'user', name: ROOT })).rejects.toBeInstanceOf(RootNameTakenError);
  });
});
