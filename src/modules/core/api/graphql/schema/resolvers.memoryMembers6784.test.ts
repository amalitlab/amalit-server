/**
 * #6784 — Query.memoryMembers: the paged member list of a group memory. Its audience is the Memory.members audience
 * (one shared predicate, canListMemoryMembers); on the member and platform-admin arms it also applies
 * canReadMemoryRecord, which Memory.members needs no extra call for because its parent record is already gated.
 * Acceptance list of the issue, red first.
 * #6901: an ambiguous legacy address is folded through this door's own gate (cor:urn:030:02, cor:api:140:03).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const memoryMembers = (args: Record<string, unknown>, c: Context) => (resolvers.Query as any).memoryMembers(null, args, c);
const typeMembers = (m: object, c: Context) => (resolvers.Memory as any).members(m, {}, c);
const ctx = (o: Partial<Context> = {}): Context => ({ db, workerCredential: null, ...o });

let n = 0;
async function mkUser(handle: string) {
  return db.user.create({ data: { id: generateId(), handle: `${handle}-6784`, githubId: 678400 + n++ } });
}
async function mkOrg(name: string) {
  return db.organization.create({ data: { id: generateId(), name, urn: name } });
}
async function join(orgId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'CONTRIBUTOR', extra: Record<string, unknown> = {}) {
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role, ...extra } as any });
}
async function mkGroup(orgId: string, name: string, cls = 'group') {
  return db.memory.create({
    data: { id: generateId(), name, urn: `acme-${name}`, class: cls, visibility: cls === 'group' ? 'GROUP' : 'ORGANIZATION', organizationId: orgId } as any,
  });
}
async function addMember(memoryId: string, userId: string, role = 'reader', createdAt?: Date) {
  await db.memoryMember.create({ data: { memoryId, userId, role, ...(createdAt ? { createdAt } : {}) } as any });
}
const refusal = async (p: Promise<unknown>) => {
  const e: any = await p.then(() => null, (x: unknown) => x as any);
  expect(e?.code).toBe('MEMORY_NOT_FOUND');
  return e;
};

let acme: { id: string };
let group: { id: string; urn: string };
let ownerU: { id: string }, adminU: { id: string }, contribU: { id: string }, memberU: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  acme = await mkOrg('acme-6784');
  ownerU = await mkUser('owner');
  adminU = await mkUser('admin');
  contribU = await mkUser('contrib');
  memberU = await mkUser('member');
  await join(acme.id, ownerU.id, 'OWNER');
  await join(acme.id, adminU.id, 'ADMIN');
  await join(acme.id, contribU.id, 'CONTRIBUTOR');
  await join(acme.id, memberU.id, 'CONTRIBUTOR');
  group = await mkGroup(acme.id, 'team-6784');
});

describe('memoryMembers (#6784)', () => {
  it.each([['OWNER'], ['ADMIN']])('an Acme %s who is not a member lists the members, with and without an owner member', async (role) => {
    const u = role === 'OWNER' ? ownerU : adminU;
    await addMember(group.id, memberU.id, 'reader');
    const page = await memoryMembers({ memoryRef: group.id }, ctx({ userId: u.id }));
    expect(page.items.map((r: any) => r.userId)).toEqual([memberU.id]);
    expect(page).toMatchObject({ total: 1, hasMore: false });
    const none = await mkGroup(acme.id, 'empty-6784');
    expect(await memoryMembers({ memoryRef: none.id }, ctx({ userId: u.id }))).toMatchObject({ items: [], total: 0, hasMore: false });
    await addMember(group.id, contribU.id, 'owner');
    expect((await memoryMembers({ memoryRef: group.id }, ctx({ userId: u.id }))).total).toBe(2);
  });

  it('a member of any role and a platform admin get the same rows as Memory.members', async () => {
    await addMember(group.id, memberU.id, 'reader', new Date('2026-01-01'));
    await addMember(group.id, contribU.id, 'writer', new Date('2026-01-02'));
    const row = await db.memory.findUniqueOrThrow({ where: { id: group.id } });
    for (const c of [ctx({ userId: memberU.id }), ctx({ userId: contribU.id }), ctx({ userId: (await mkUser('pa')).id, roles: ['ADMIN'] })]) {
      const page = await memoryMembers({ memoryRef: group.id }, c);
      const viaType = await typeMembers(row, c);
      expect(page.items.map((r: any) => r.userId)).toEqual(viaType.map((r: any) => r.userId));
      expect(page.items).toHaveLength(2);
    }
  });

  it('refuses every other caller with the same MEMORY_NOT_FOUND as an unknown ref', async () => {
    await addMember(group.id, memberU.id);
    const other = await mkOrg('other-6784');
    const otherOwner = await mkUser('other-owner');
    await join(other.id, otherOwner.id, 'OWNER');
    const revoked = await mkUser('revoked');
    await join(acme.id, revoked.id, 'OWNER', { deletedAt: new Date() });
    const deadOrg = await mkOrg('dead-6784');
    const deadOwner = await mkUser('dead-owner');
    await join(deadOrg.id, deadOwner.id, 'OWNER');
    const deadGroup = await mkGroup(deadOrg.id, 'dead-team');
    await db.organization.update({ where: { id: deadOrg.id }, data: { deletedAt: new Date() } });
    const callers: Array<[string, Context, string]> = [
      ['contributor non-member', ctx({ userId: contribU.id }), group.id],
      ['other org owner', ctx({ userId: otherOwner.id }), group.id],
      ['revoked owner', ctx({ userId: revoked.id }), group.id],
      ['owner of a deleted org', ctx({ userId: deadOwner.id }), deadGroup.id],
      ['app key', ctx({ userId: ownerU.id, appKeyId: 'k' }), group.id],
      ['run', ctx({ userId: ownerU.id, clientId: 'run:abc' }), group.id],
      ['impersonated owner', ctx({ userId: ownerU.id, impersonation: { sessionId: 's', actorUserId: 'a', orgId: acme.id, expiresAt: new Date() } as any }), group.id],
      ['app key with no user', ctx({ appKeyId: 'k' }), group.id],
      ['anonymous', ctx(), group.id],
    ];
    const missing = generateId();
    const unknown = await refusal(memoryMembers({ memoryRef: missing }, ctx({ userId: ownerU.id })));
    for (const [, c, ref] of callers) {
      const e = await refusal(memoryMembers({ memoryRef: ref }, c));
      expect(e.constructor).toBe(unknown.constructor);
      expect(e.message).not.toContain(ref); // cor:api:140:03: the caller's own value is never echoed
      expect(e.ref).toBe(ref);
      expect(e.message.split(ref).join('<ref>')).toBe(unknown.message.split(missing).join('<ref>'));
    }
  });

  it('a deleted memory answers MEMORY_NOT_FOUND', async () => {
    await db.memory.update({ where: { id: group.id }, data: { deletedAt: new Date() } });
    await refusal(memoryMembers({ memoryRef: group.id }, ctx({ userId: ownerU.id })));
  });

  it('a memory of another class: an empty page for who can open it, MEMORY_NOT_FOUND otherwise', async () => {
    const know = await mkGroup(acme.id, 'know-6784', 'knowledge');
    expect(await memoryMembers({ memoryRef: know.id }, ctx({ userId: memberU.id }))).toEqual({ items: [], total: 0, hasMore: false });
    const stranger = await mkUser('stranger');
    await refusal(memoryMembers({ memoryRef: know.id }, ctx({ userId: stranger.id })));
  });

  it('pages 21 members: page 1 hasMore, pages together return each once, createdAt then userId', async () => {
    const t = new Date('2026-02-01');
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      const u = await mkUser(`m${i}`);
      ids.push(u.id);
      await addMember(group.id, u.id, 'reader', t); // identical createdAt: userId breaks the tie
    }
    const c = ctx({ userId: ownerU.id });
    const p1 = await memoryMembers({ memoryRef: group.id }, c);
    expect(p1).toMatchObject({ total: 21, hasMore: true });
    expect(p1.items).toHaveLength(20);
    const p2 = await memoryMembers({ memoryRef: group.id, offset: 20 }, c);
    expect(p2.hasMore).toBe(false);
    const got = [...p1.items, ...p2.items].map((r: any) => r.userId);
    expect(got).toEqual([...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))); // ids are lowercase hex, so byte order equals the database order
    expect(await memoryMembers({ memoryRef: group.id, limit: 0 }, c)).toMatchObject({ items: [], total: 21, hasMore: true });
  });

  it('MemoryMember.memory applies the memory\'s own gate: null for an org admin who is not a member', async () => {
    await addMember(group.id, memberU.id);
    const c = ctx({ userId: adminU.id });
    const page = await memoryMembers({ memoryRef: group.id }, c);
    expect(await (resolvers.MemoryMember as any).memory(page.items[0], {}, c)).toBeNull();
  });
  it("Memory.members narrows the same way: no rows for an impersonated, App-key or run organization OWNER who is not a member", async () => {
    await addMember(group.id, memberU.id);
    const row = await db.memory.findUniqueOrThrow({ where: { id: group.id } });
    const imp = { sessionId: 's', actorUserId: 'a', orgId: acme.id, expiresAt: new Date() } as any;
    expect(await typeMembers(row, ctx({ userId: ownerU.id }))).toHaveLength(1);
    for (const c of [ctx({ userId: ownerU.id, impersonation: imp }), ctx({ userId: ownerU.id, appKeyId: 'k' }), ctx({ userId: ownerU.id, clientId: 'run:abc' })]) {
      expect(await typeMembers(row, c)).toEqual([]);
    }
  });

  it('a member who is impersonated into another organization does not list this organization\'s group memory', async () => {
    await addMember(group.id, memberU.id);
    const other = await mkOrg('imp-other-6784');
    const imp = { sessionId: 's', actorUserId: 'a', orgId: other.id, expiresAt: new Date() } as any;
    await refusal(memoryMembers({ memoryRef: group.id }, ctx({ userId: memberU.id, impersonation: imp })));
  });

  it('a session (bound or not) is not refused: the person-credential rule is the credential, not the session', async () => {
    await addMember(group.id, memberU.id);
    expect((await memoryMembers({ memoryRef: group.id }, ctx({ userId: ownerU.id, sessionId: 'sess-6784' }))).total).toBe(1);
  });

  it('caps the page at 200 and treats a negative offset as 0', async () => {
    await addMember(group.id, memberU.id);
    expect((await memoryMembers({ memoryRef: group.id, limit: 201, offset: -5 }, ctx({ userId: ownerU.id }))).items).toHaveLength(1);
    expect(await memoryMembers({ memoryRef: group.id, limit: -1 }, ctx({ userId: ownerU.id }))).toMatchObject({ items: [], total: 1, hasMore: true });
  });

  it('name and email of a member stay null for an org admin who shares no organization with them (cor:acl:070:01)', async () => {
    const outsider = await mkUser('outsider');
    await db.user.update({ where: { id: outsider.id }, data: { email: 'outsider-6784@example.test', name: 'Out Sider' } });
    await addMember(group.id, outsider.id);
    const c = ctx({ userId: ownerU.id });
    const page = await memoryMembers({ memoryRef: group.id }, c);
    const user = await (resolvers.MemoryMember as any).user(page.items[0], {}, c);
    expect(await (resolvers.User as any).email(user, {}, c)).toBeNull();
    expect(await (resolvers.User as any).name(user, {}, c)).toBeNull();
  });
});

describe('memoryMembers, an ambiguous legacy address (#6901, cor:urn:030:02, cor:api:140:03)', () => {
  const NONE = 'amb6901:none';
  const ONE = 'amb6901:one';
  const MISSING = 'amb6901:missing';
  const claim = (id: string, legacyUrn: string) => db.memory.update({ where: { id }, data: { legacyUrn } });
  let elsewhere: { id: string };
  let outsider: { id: string };

  beforeEach(async () => {
    elsewhere = await mkOrg('elsewhere-6901');
    outsider = await mkUser('outsider');
    await join(elsewhere.id, outsider.id, 'OWNER');
  });

  it('the caller reads none of the claimants: MEMORY_NOT_FOUND, the same as an unknown address (an Acme ADMIN who is not a member included)', async () => {
    const a = await mkGroup(elsewhere.id, 'amb-a-6901');
    const b = await mkGroup(elsewhere.id, 'amb-b-6901');
    await claim(a.id, NONE);
    await claim(b.id, NONE);
    const unknown = await refusal(memoryMembers({ memoryRef: MISSING }, ctx({ userId: adminU.id })));
    for (const u of [adminU, contribU]) {
      const e = await refusal(memoryMembers({ memoryRef: NONE }, ctx({ userId: u.id })));
      expect(e.message.split(NONE).join('<ref>')).toBe(unknown.message.split(MISSING).join('<ref>'));
    }
  });

  it('claimants whose only reader is an organization ADMIN who is not a member: the caller reads them by the organization arm, so the ambiguity stands', async () => {
    const a = await mkGroup(acme.id, 'amb-c-6901');
    const b = await mkGroup(acme.id, 'amb-d-6901');
    await claim(a.id, ONE);
    await claim(b.id, ONE);
    const e: any = await memoryMembers({ memoryRef: ONE }, ctx({ userId: adminU.id })).then(() => null, (x: unknown) => x as any);
    expect(e?.message).toMatch(/AMBIGUOUS_LEGACY_URN/);
    expect(e?.code).not.toBe('MEMORY_NOT_FOUND');
    // The same address is concealed from an Acme CONTRIBUTOR who is not a member: this door's gate admits nobody there.
    await refusal(memoryMembers({ memoryRef: ONE }, ctx({ userId: contribU.id })));
  });

  it('the caller reads one claimant of two (the other in a foreign organization): the ambiguity refusal, no claimant named, no count, never a silent pick', async () => {
    const mine = await mkGroup(acme.id, 'amb-e-6901');
    const theirs = await mkGroup(elsewhere.id, 'amb-f-6901');
    await addMember(mine.id, memberU.id, 'reader');
    await claim(mine.id, ONE);
    await claim(theirs.id, ONE);
    for (const u of [adminU, memberU]) {
      const e: any = await memoryMembers({ memoryRef: ONE }, ctx({ userId: u.id })).then(() => 'resolved', (x: unknown) => x as any);
      expect(e).not.toBe('resolved');
      expect(e.message).toMatch(/AMBIGUOUS_LEGACY_URN/);
      // The fixed refusal text: it quotes no claimant and gives no count.
      expect(e.message).toBe('AMBIGUOUS_LEGACY_URN: the legacy URN matches more than one entity; use its id or current URN.');
    }
  });

  // #7529 (the P3s of #7506): the two branches of the claimant callback, pinned through the fold. Each fails against the
  // mutant named in its comment.
  it('a claimant the caller is a member of is not read by an impersonation bound to another organization: MEMORY_NOT_FOUND, no ambiguity', async () => {
    // Mutant: the callback is `memoryMembersArm(ctx, claimant) !== null`, without canReadMemoryRecord: the member arm
    // admits `mine`, and the caller gets AMBIGUOUS_LEGACY_URN, which confirms that two memories hold the address.
    const mine = await mkGroup(acme.id, 'amb-g-7529');
    const theirs = await mkGroup(elsewhere.id, 'amb-h-7529');
    await addMember(mine.id, memberU.id, 'reader');
    await claim(mine.id, ONE);
    await claim(theirs.id, ONE);
    const bound = { sessionId: 's', actorUserId: 'a', orgId: elsewhere.id, expiresAt: new Date() } as any;
    await refusal(memoryMembers({ memoryRef: ONE }, ctx({ userId: memberU.id, impersonation: bound })));
    // Control: the same caller, not impersonated, reads `mine`, so the ambiguity stands.
    const e: any = await memoryMembers({ memoryRef: ONE }, ctx({ userId: memberU.id })).then(() => null, (x: unknown) => x as any);
    expect(e?.message).toMatch(/AMBIGUOUS_LEGACY_URN/);
  });

  it('a claimant of another class the caller can open counts as read: the ambiguity refusal, not MEMORY_NOT_FOUND', async () => {
    // Mutant: the callback drops the class branch (every claimant goes through the member-list audience): a non-group
    // claimant admits nobody who is not a member or an organization admin, so the CONTRIBUTOR gets MEMORY_NOT_FOUND.
    const know = await mkGroup(acme.id, 'amb-i-7529', 'knowledge');
    const theirs = await mkGroup(elsewhere.id, 'amb-j-7529');
    await claim(know.id, ONE);
    await claim(theirs.id, ONE);
    const e: any = await memoryMembers({ memoryRef: ONE }, ctx({ userId: contribU.id })).then(() => null, (x: unknown) => x as any);
    expect(e?.message).toMatch(/AMBIGUOUS_LEGACY_URN/);
    expect(e?.code).not.toBe('MEMORY_NOT_FOUND');
    // Control: a caller who can open neither claimant is concealed.
    await refusal(memoryMembers({ memoryRef: ONE }, ctx({ userId: outsider.id, impersonation: { sessionId: 's', actorUserId: 'a', orgId: acme.id, expiresAt: new Date() } as any })));
  });
});
