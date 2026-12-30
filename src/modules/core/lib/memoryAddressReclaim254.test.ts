/**
 * hadron-internal#254: `requireMemoryAddressReclaim` turns only the org gate's typed denial into MEMORY_NAME_UNAVAILABLE.
 * A caller who holds memory.create passes, and any other error (a database fault) is thrown as it came. No database: the
 * caller's `db` answers the two reads the gate makes.
 */
import { GraphQLError } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { OrgActionCaller } from '../../auth/lib/auth/orgAction.js';
import { MEMORY_NAME_UNAVAILABLE, requireMemoryAddressReclaim } from './memoryNameUnavailable.js';

const caller = (role: string | null, fault?: Error): OrgActionCaller => ({
  userId: 'u254',
  roles: [],
  db: {
    orgMember: { findFirst: async () => { if (fault) throw fault; return role ? { role } : null; } },
    principalGrant: { findMany: async () => [] },
  } as unknown as OrgActionCaller['db'],
});

describe('hadron-internal#254 requireMemoryAddressReclaim', () => {
  it('an ADMIN of the org (memory.create) passes', async () => {
    await expect(requireMemoryAddressReclaim(caller('ADMIN'), 'org254')).resolves.toBeUndefined();
  });

  it.each([['a CONTRIBUTOR', 'CONTRIBUTOR'], ['a READER', 'READER'], ['no member', null]] as const)('%s gets MEMORY_NAME_UNAVAILABLE', async (_who, role) => {
    await expect(requireMemoryAddressReclaim(caller(role), 'org254')).rejects.toMatchObject({ extensions: { code: MEMORY_NAME_UNAVAILABLE } });
  });

  it('a database fault is thrown as it came, not turned into the refusal', async () => {
    const fault = new Error('connection lost');
    await expect(requireMemoryAddressReclaim(caller('CONTRIBUTOR', fault), 'org254')).rejects.toBe(fault);
  });

  // #8872: only the gate's own typed denial is turned into the refusal. A GraphQLError with another code is not "a GraphQLError":
  // a check loosened to `instanceof GraphQLError` alone would turn these into MEMORY_NAME_UNAVAILABLE.
  it.each(['UNAUTHENTICATED', 'INTERNAL_SERVER_ERROR'])('a GraphQLError with code %s from the gate is thrown unchanged, not turned into the refusal', async (code) => {
    const other = new GraphQLError('not the denial', { extensions: { code } });
    await expect(requireMemoryAddressReclaim(caller('CONTRIBUTOR', other), 'org254')).rejects.toBe(other);
  });
});
