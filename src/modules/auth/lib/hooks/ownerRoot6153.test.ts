/**
 * #6153 (Q4, Holger 2026-12-04): the two in-transaction hooks `auth` declares for a change of an owner's root name.
 * No database: the hook only passes the caller's transaction client to its handlers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../../generated/prisma/index.js';
import {
  clearOwnerRootHandlers,
  OwnerRootHookOrderError,
  OwnerRootHookUnregisteredError,
  ownerRootHandlerNames,
  registerOwnerRootRenamedHandler,
  registerUsersMergedHandler,
  runOwnerRootRenamed,
  runUsersMerged,
  type OwnerRootRenamed,
  type UsersMerged,
} from './ownerRoot.js';

const tx = { marker: 'the caller transaction' } as unknown as Prisma.TransactionClient;
const renamed: OwnerRootRenamed = { owner: { kind: 'user', id: 'u1' }, oldRoot: 'old', newRoot: 'new' };
const merged: UsersMerged = { sourceUserId: 's', targetUserId: 't', targetHandle: 'target', sourceHandle: 'source' };

beforeEach(() => clearOwnerRootHandlers());

describe('with no handler registered', () => {
  it('a rename is refused, never run as a no-op', async () => {
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
  it('a merge is refused, never run as a no-op', async () => {
    await expect(runUsersMerged(tx, merged)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
  it('a handler of the other hook does not satisfy this one', async () => {
    registerUsersMergedHandler('platform', async () => {});
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
    clearOwnerRootHandlers();
    registerOwnerRootRenamedHandler('platform', async () => {});
    await expect(runUsersMerged(tx, merged)).rejects.toBeInstanceOf(OwnerRootHookUnregisteredError);
  });
});

// #7237 (Blind F1 of #7221): a platform handler that runs before core's would rewrite Agents and Apps under a memory
// that has not moved, and `run()` otherwise only checks that core is registered, not where.
describe('core runs first', () => {
  it('a rename whose platform handler was registered before core is refused, and no handler runs', async () => {
    const calls: string[] = [];
    registerOwnerRootRenamedHandler('platform', async () => { calls.push('platform'); });
    registerOwnerRootRenamedHandler('core', async () => { calls.push('core'); });
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBeInstanceOf(OwnerRootHookOrderError);
    expect(calls).toEqual([]);
  });
  it('a merge whose platform handler was registered before core is refused, and no handler runs', async () => {
    const calls: string[] = [];
    registerUsersMergedHandler('platform', async () => { calls.push('platform'); });
    registerUsersMergedHandler('core', async () => { calls.push('core'); });
    await expect(runUsersMerged(tx, merged)).rejects.toBeInstanceOf(OwnerRootHookOrderError);
    expect(calls).toEqual([]);
  });
  it('control: core registered first, then platform, runs in that order', async () => {
    const calls: string[] = [];
    registerOwnerRootRenamedHandler('core', async () => { calls.push('core'); });
    registerOwnerRootRenamedHandler('platform', async () => { calls.push('platform'); });
    await runOwnerRootRenamed(tx, renamed);
    expect(calls).toEqual(['core', 'platform']);
  });
  it('re-registering core keeps its place, so it still runs first', async () => {
    const calls: string[] = [];
    registerUsersMergedHandler('core', async () => { calls.push('core, old'); });
    registerUsersMergedHandler('platform', async () => { calls.push('platform'); });
    registerUsersMergedHandler('core', async () => { calls.push('core, new'); });
    await runUsersMerged(tx, merged);
    expect(calls).toEqual(['core, new', 'platform']);
  });
});

describe('handlers', () => {
  it('each gets the caller transaction client and the fact, in the order they were registered', async () => {
    const calls: Array<[string, unknown, unknown]> = [];
    registerOwnerRootRenamedHandler('core', async (t, f) => { calls.push(['first', t, f]); });
    registerOwnerRootRenamedHandler('second', async (t, f) => { calls.push(['second', t, f]); });
    await runOwnerRootRenamed(tx, renamed);
    expect(calls).toEqual([['first', tx, renamed], ['second', tx, renamed]]);
  });

  it('run one after another: the second starts only when the first has finished', async () => {
    const order: string[] = [];
    registerUsersMergedHandler('core', async () => {
      await new Promise((r) => setTimeout(r, 20));
      order.push('first done');
    });
    registerUsersMergedHandler('second', async () => { order.push('second start'); });
    await runUsersMerged(tx, merged);
    expect(order).toEqual(['first done', 'second start']);
  });

  it('one that throws fails the run with its own error, and no later handler runs', async () => {
    const boom = new Error('cascade refused');
    let later = false;
    registerOwnerRootRenamedHandler('core', async () => { throw boom; });
    registerOwnerRootRenamedHandler('second', async () => { later = true; });
    await expect(runOwnerRootRenamed(tx, renamed)).rejects.toBe(boom);
    expect(later).toBe(false);
  });

  it('registering a name again replaces its handler and keeps its place', async () => {
    const calls: string[] = [];
    registerOwnerRootRenamedHandler('core', async () => { calls.push('first, old'); });
    registerOwnerRootRenamedHandler('second', async () => { calls.push('second'); });
    registerOwnerRootRenamedHandler('core', async () => { calls.push('first, new'); });
    await runOwnerRootRenamed(tx, renamed);
    expect(calls).toEqual(['first, new', 'second']);
  });

  it('are listed by name, per hook', () => {
    registerOwnerRootRenamedHandler('platform', async () => {});
    registerUsersMergedHandler('platform', async () => {});
    registerUsersMergedHandler('other', async () => {});
    expect(ownerRootHandlerNames()).toEqual({ ownerRootRenamed: ['platform'], usersMerged: ['platform', 'other'] });
  });
});
