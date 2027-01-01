/**
 * amalit-server#9473 item 1: the erase loop in `eraseChannelMembersOfUser` builds each stamp's `where` and `data` through
 * `channelMemberStampErasure`, typed as Prisma's own inputs, so a misspelled column is a compile error (it was a computed key
 * `{ [stamp]: userId }`, which widens to an index signature and lets Prisma accept any name). Proven three ways: the builder's
 * return type IS Prisma's input type (`tsc` fails if it widens), each stamp names exactly its own column at run time, and the
 * statements still run in the order the deletion recordings depend on.
 */
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/index.js';
import {
  CHANNEL_MEMBER_ERASED_MARKER,
  CHANNEL_MEMBER_PERSON_STAMPS,
  channelMemberStampErasure,
  eraseChannelMembersOfUser,
} from './channelMemberPerson.js';

describe('#9473 the erase loop is typed against the schema', () => {
  it('the builder returns Prisma\'s own where and data types, not an index signature', () => {
    const { where, data } = channelMemberStampErasure('addedBy', 'u1');
    expectTypeOf(where).toEqualTypeOf<Prisma.ChannelMemberWhereInput>();
    expectTypeOf(data).toEqualTypeOf<Prisma.ChannelMemberUpdateManyMutationInput>();
    // Never called: it only has to fail to compile. A stamp that is not one of the person stamps is refused by the type.
    const refused = () => channelMemberStampErasure(
      // @ts-expect-error 'addedByy' is not a person stamp
      'addedByy',
      'u1',
    );
    expect(refused).toBeTypeOf('function');
  });

  it('a misspelled column in a ChannelMember input does not compile (the check the typed builder gives the loop)', () => {
    // @ts-expect-error addedByy is not a column of channel_members
    const bad: Prisma.ChannelMemberWhereInput = { addedByy: 'u1' };
    expect(bad).toBeDefined();
  });

  it.each(CHANNEL_MEMBER_PERSON_STAMPS)('%s: the where names that column with the person, the data sets that column to the marker, nothing else', (stamp) => {
    const { where, data } = channelMemberStampErasure(stamp, 'u1');
    expect(where).toEqual({ [stamp]: 'u1' });
    expect(data).toEqual({ [stamp]: CHANNEL_MEMBER_ERASED_MARKER });
  });

  it('the statements run in the recorded order: the memberships first, then addedBy, removedBy, pausedBy', async () => {
    const calls: string[] = [];
    const tx = {
      channelMember: {
        deleteMany: vi.fn(async () => { calls.push('deleteMany'); return { count: 0 }; }),
        updateMany: vi.fn(async (args: { where: Record<string, unknown> }) => { calls.push(`updateMany:${Object.keys(args.where)[0]}`); return { count: 0 }; }),
      },
    } as unknown as Prisma.TransactionClient;
    await eraseChannelMembersOfUser(tx, 'u1');
    expect(calls).toEqual(['deleteMany', 'updateMany:addedBy', 'updateMany:removedBy', 'updateMany:pausedBy']);
  });
});
