/**
 * #1880 (S4): the body of the rule `sessionCredentialReach`, row by row, on an in-memory database: the organization-owned
 * and the person-owned App, every operation, and a credential or App it cannot find. The end-to-end pins over HTTP are
 * `src/composition/test/workerCredentialReach1880.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import type { AccessOperation } from '../../../core/needs.js';
import { sessionCredentialAllows, sessionCredentialOrganizationId, sessionCredentialReachesApp } from './sessionCredentialReach.js';
import { platformMemoryAccessRules } from './memoryAccessRules.js';

type Row = { id: string; class: string; userId: string | null; organizationId: string | null; ownerUserId: string | null; visibility: string; deletedAt?: Date | null };

function fakeDb(app: { organizationId: string | null; ownerUserId: string | null } | null, rows: Row[], counter = { reads: 0 }) {
  const credential = { id: 'cred', appId: 'app', holderUserId: 'leo', workerId: 'ann' };
  const workers = [{ id: 'ann', memoryId: 'ann-wm' }, { id: 'ben', memoryId: 'ben-wm' }];
  return {
    counter,
    workerSessionCredential: { findUnique: async ({ where }: any) => { counter.reads += 1; return where.id === credential.id ? credential : null; } },
    // A copy per read, as a database gives: a cached answer must not change with the row.
    app: { findUnique: async () => { counter.reads += 1; return app && { ...app }; } },
    memory: { findMany: async ({ where }: any) => rows.filter((r) => where.id.in.includes(r.id) && !r.deletedAt) },
    worker: { findMany: async ({ where }: any) => workers.filter((w) => where.memoryId.in.includes(w.memoryId)) },
  } as any;
}

const row = (id: string, over: Partial<Row>): Row => ({ id, class: 'knowledge', userId: null, organizationId: null, ownerUserId: null, visibility: 'ORGANIZATION', ...over });

const orgRows = [
  row('home', { organizationId: 'home' }),
  row('away', { organizationId: 'away' }),
  row('personal', { organizationId: 'home', class: 'personal', userId: 'leo' }),
  row('private', { ownerUserId: 'leo', class: 'private', userId: 'leo' }),
  row('other-personal', { organizationId: 'home', class: 'personal', userId: 'mia' }),
  row('public', { organizationId: 'away', visibility: 'PUBLIC' }),
  row('ann-wm', { organizationId: 'home', class: 'app' }),
  row('ben-wm', { organizationId: 'home', class: 'app' }),
  row('gone', { organizationId: 'home', deletedAt: new Date() }),
];
const ids = orgRows.map((r) => r.id);
const sorted = async (op: AccessOperation, db = fakeDb({ organizationId: 'home', ownerUserId: null }, orgRows)) =>
  [...await sessionCredentialAllows(db, 'cred', ids, op)].sort();

describe('#1880 S4: sessionCredentialAllows', () => {
  it('reads, lists and records what the owning organization holds, and PUBLIC knowledge', async () => {
    const expected = ['ann-wm', 'ben-wm', 'home', 'other-personal', 'public'];
    for (const op of ['read', 'list', 'record'] as const) expect(await sorted(op), op).toEqual(expected);
  });

  it('writes and deletes only the organization rows that are not another worker\'s working memory, never PUBLIC knowledge', async () => {
    for (const op of ['write', 'delete'] as const) expect(await sorted(op), op).toEqual(['ann-wm', 'home', 'other-personal']);
  });

  it("never reaches its holder's personal or private memories, a deleted row, or another organization's", async () => {
    for (const op of ['read', 'write', 'list', 'record', 'delete'] as const) {
      const got = await sorted(op);
      for (const id of ['personal', 'private', 'gone', 'away']) expect(got, `${op} ${id}`).not.toContain(id);
    }
  });

  it('on a person-owned App, reaches what that person owns, except the holder\'s personal and private', async () => {
    const rows = [
      row('mine', { ownerUserId: 'leo' }),
      row('private', { ownerUserId: 'leo', class: 'private', userId: 'leo' }),
      row('org', { organizationId: 'home' }),
      row('theirs', { ownerUserId: 'mia' }),
    ];
    const db = fakeDb({ organizationId: null, ownerUserId: 'leo' }, rows);
    expect([...await sessionCredentialAllows(db, 'cred', rows.map((r) => r.id), 'read')]).toEqual(['mine']);
    // An App with neither owner reaches no owner's rows.
    const none = fakeDb({ organizationId: null, ownerUserId: null }, rows);
    expect([...await sessionCredentialAllows(none, 'cred', rows.map((r) => r.id), 'read')]).toEqual([]);
  });

  it('reaches nothing for a credential or an App it cannot find', async () => {
    expect([...await sessionCredentialAllows(fakeDb({ organizationId: 'home', ownerUserId: null }, orgRows), 'nope', ids, 'read')]).toEqual([]);
    expect([...await sessionCredentialAllows(fakeDb(null, orgRows), 'cred', ids, 'read')]).toEqual([]);
  });

  it("reads the credential's App on every call, so a change of owner is seen at once (no memo across requests)", async () => {
    const app = { organizationId: 'home' as string | null, ownerUserId: null as string | null };
    const db = fakeDb(app, orgRows);
    expect([...await sessionCredentialAllows(db, 'cred', ['home'], 'read')]).toEqual(['home']);
    app.organizationId = 'away';
    expect([...await sessionCredentialAllows(db, 'cred', ['home'], 'read')]).toEqual([]);
    expect(await sessionCredentialReachesApp(db, 'cred', { organizationId: 'home', ownerUserId: null })).toBe(false);
  });

  it('acts only in Apps of its own App\'s owner', async () => {
    const org = fakeDb({ organizationId: 'home', ownerUserId: null }, []);
    expect(await sessionCredentialReachesApp(org, 'cred', { organizationId: 'home', ownerUserId: null })).toBe(true);
    expect(await sessionCredentialReachesApp(org, 'cred', { organizationId: 'away', ownerUserId: null })).toBe(false);
    expect(await sessionCredentialReachesApp(org, 'cred', { organizationId: null, ownerUserId: 'leo' })).toBe(false);
    const person = fakeDb({ organizationId: null, ownerUserId: 'leo' }, []);
    expect(await sessionCredentialReachesApp(person, 'cred', { organizationId: null, ownerUserId: 'leo' })).toBe(true);
    expect(await sessionCredentialReachesApp(person, 'cred', { organizationId: null, ownerUserId: 'mia' })).toBe(false);
    expect(await sessionCredentialReachesApp(person, 'cred', { organizationId: 'home', ownerUserId: null })).toBe(false);
    expect(await sessionCredentialReachesApp(org, 'nope', { organizationId: 'home', ownerUserId: null })).toBe(false);
  });

  it('keeps nothing on the caller object between two asks: the registered rule sees a moved App (Byron, local delta P3)', async () => {
    const app = { organizationId: 'home' as string | null, ownerUserId: null as string | null };
    const db = fakeDb(app, orgRows);
    // One caller object, as MCP keeps one per connection.
    const caller = { userId: 'leo', roles: [], workerCredential: { id: 'cred', sessionId: 's', workerId: 'ann' } } as never;
    const ask = () => platformMemoryAccessRules.sessionCredentialReach.allows({ db, caller, memoryIds: ['home'], operation: 'read' });
    expect([...await ask()]).toEqual(['home']);
    app.organizationId = 'away';
    expect([...await ask()]).toEqual([]);
  });
});

describe('hadron-internal#213: sessionCredentialOrganizationId, the one organization whose scopes a credential reads', () => {
  const rule = platformMemoryAccessRules.sessionCredentialReach;
  it('is the organization of the credential\'s App', async () => {
    const db = fakeDb({ organizationId: 'home', ownerUserId: null }, []);
    expect(await sessionCredentialOrganizationId(db, 'cred')).toBe('home');
    expect(await rule.organizationReached({ db, caller: { workerCredential: { id: 'cred' } } as any })).toBe('home');
  });
  it('is none for a person-owned App, a missing credential, a missing App, and a caller with no credential id', async () => {
    expect(await sessionCredentialOrganizationId(fakeDb({ organizationId: null, ownerUserId: 'pat' }, []), 'cred')).toBeNull();
    expect(await sessionCredentialOrganizationId(fakeDb({ organizationId: 'home', ownerUserId: null }, []), 'other')).toBeNull();
    expect(await sessionCredentialOrganizationId(fakeDb(null, []), 'cred')).toBeNull();
    expect(await sessionCredentialOrganizationId(fakeDb({ organizationId: 'home', ownerUserId: null, deletedAt: new Date() } as never, []), 'cred')).toBeNull();
    expect(await rule.organizationReached({ db: fakeDb({ organizationId: 'home', ownerUserId: null }, []), caller: {} as any })).toBeNull();
  });
});
