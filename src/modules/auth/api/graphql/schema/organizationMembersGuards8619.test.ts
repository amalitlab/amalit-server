/**
 * amalit-server#8619 (follow-ups of #8591's blind seat): the two guards around an organization's roster.
 *
 * - F2: `attachOrganizationMembers` refuses an organization closed to this caller (cor:acl:110:02 S3). The closed marker survives
 *   the spread, so `Organization.members` would still answer such a row with an empty list; the throw makes the precondition
 *   ("only after the door's gate passed") loud instead of relying on that.
 * - F4: `Organization.members` on a row that arrives with no roster throws, and the server log names the organization and the
 *   field path, with no member data. The client's error stays as it was.
 *
 * No database: a context whose `db` throws on any access proves nothing is read.
 *
 * #8815 pins the log line itself: its exact keys, values that carry no member data, and a path of server type names, not the
 * client's response keys (aliases).
 */
import type { GraphQLResolveInfo } from 'graphql';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redirectLogOutput } from '../../../../../shared/lib/log/index.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { closeOrganization } from '../../../lib/auth/closedOrganization.js';
import { attachOrganizationMembers } from '../../../lib/auth/userOrganizationMemberships.js';
import { authTypeResolvers } from './resolvers.types.js';

/**
 * Throws on any model or method a resolver could read. `then` and symbol keys answer undefined (#8815 item 4): an await, a
 * thenable check or a failure printer touches them, and a throw there would hide the test's real failure.
 */
const noDb = new Proxy({}, {
  get: (_t, p) => {
    if (p === 'then' || typeof p === 'symbol') return undefined;
    throw new Error(`unexpected database read: ${String(p)}`);
  },
});
const person = { userId: 'u8619', roles: ['READER'], db: noDb } as unknown as AuthRequest;
const row = () => ({ id: 'org8619', name: 'Org 8619', urn: 'org-8619' });

describe('#8815 item 4: the no-database context', () => {
  it('throws on a model read, and lets an await, a thenable check and a printer through', async () => {
    expect(() => (noDb as { orgMember: unknown }).orgMember).toThrow('unexpected database read: orgMember');
    expect(await Promise.resolve(noDb)).toBe(noDb);
    expect(String(Object.prototype.toString.call(noDb))).toBe('[object Object]');
    expect((noDb as { [Symbol.iterator]?: unknown })[Symbol.iterator]).toBeUndefined();
  });
});

describe('#8619 F2 attachOrganizationMembers: only an organization the door has opened to this caller', () => {
  it('an open row gets its roster as a function, read only when called; the row itself is unchanged', () => {
    const attached = attachOrganizationMembers(person, row());
    expect(attached).toMatchObject(row());
    expect(typeof attached.members).toBe('function');
  });

  it('a closed row is a door bug: it throws, and reads nothing', () => {
    const closed = closeOrganization(row())!;
    expect(() => attachOrganizationMembers(person, closed)).toThrow(/closed to this caller \(#8619\)/);
  });
});

describe('#8619 F4 Organization.members on a row with no roster', () => {
  let logged: Record<string, unknown>[];
  let undo: () => void;
  beforeEach(() => {
    logged = [];
    undo = redirectLogOutput((line) => { logged.push(JSON.parse(line) as Record<string, unknown>); }, 'trace');
  });
  afterEach(() => undo());

  const info = {
    path: { prev: { prev: { prev: undefined, key: 'app', typename: 'Query' }, key: 'organization', typename: 'App' }, key: 'members', typename: 'Organization' },
    fieldName: 'members',
  } as unknown as GraphQLResolveInfo;
  const members = (o: object) => authTypeResolvers.Organization.members(o, {}, person, info);

  it('throws the same error to the client, naming no organization', () => {
    expect(() => members(row())).toThrow('Organization.members: this door returned an organization without its roster (#8588).');
  });

  /**
   * #8815 items 2 and 6: the line's keys are exactly the event's three and the logger's fixed ones, so no field (the whole row,
   * the caller's id) can join it unseen; and no value carries the row's name or urn, nor the caller's id.
   */
  it('logs the organization and the field path, and no member data', () => {
    expect(() => members({ ...row(), memberCount: 3 })).toThrow();
    const lines = logged.filter((l) => l.event === 'organization.members_without_roster');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'error', organizationId: 'org8619', path: 'Query > App > Organization.members' });
    expect(Object.keys(lines[0]).sort()).toEqual(['event', 'level', 'msg', 'organizationId', 'path', 'release', 'service', 'time']);
    const serialized = JSON.stringify(lines[0]);
    for (const secret of [row().name, row().urn, person.userId!]) expect(serialized).not.toContain(secret);
  });

  /**
   * #8815 item 3: the path is the chain of server type names, so a client's aliases (any name it likes, any length) never reach
   * the log, and a list index does not split one door into many lines.
   */
  it('logs type names, not the response keys the client chose', () => {
    const aliased = {
      path: {
        prev: { prev: { prev: { prev: undefined, key: 'x'.repeat(500), typename: 'Query' }, key: 0, typename: undefined }, key: 'anyAlias', typename: 'App' },
        key: 'rosterAlias',
        typename: 'Organization',
      },
      fieldName: 'members',
    } as unknown as GraphQLResolveInfo;
    expect(() => authTypeResolvers.Organization.members(row(), {}, person, aliased)).toThrow();
    const [line] = logged.filter((l) => l.event === 'organization.members_without_roster');
    expect(line.path).toBe('Query > App > Organization.members');
  });

  it('a row that has its roster, or is closed, or a key caller, neither throws nor logs', async () => {
    expect(await members({ ...row(), members: () => Promise.resolve([]) })).toEqual([]);
    expect(members({ ...row(), members: [] })).toEqual([]);
    expect(members(closeOrganization(row())!)).toEqual([]);
    expect(authTypeResolvers.Organization.members(row(), {}, { ...person, appKeyId: 'k' } as AuthRequest, info)).toEqual([]);
    expect(logged.filter((l) => l.event === 'organization.members_without_roster')).toEqual([]);
  });
});
