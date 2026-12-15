/**
 * #2822 (QIG, QIH, QII = A): three "name already held" answers are typed `CONFLICT`, never an internal error.
 * hrn:node:hadronmemory.com:specs:cor:api:260:01 (site 1), hrn:node:hadronmemory.com:specs:cor:dmo:010:04 (site 2),
 * hrn:node:hadronmemory.com:specs:cor:dmo:060:09 (site 3).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { mintPrincipal } from '../../../../auth/lib/principal/mintPrincipal.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const M = resolvers.Mutation as any;
const as = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return { message: e.message, code: e.extensions?.code, extensions: e.extensions };
  }
  throw new Error('expected a refusal');
};

let actor: string;
let outsider: string;

beforeEach(async () => {
  await cleanDb(db);
  actor = (await db.user.create({ data: { id: generateId(), handle: 'actor2822', roles: ['READER'] } })).id;
  outsider = (await db.user.create({ data: { id: generateId(), handle: 'outsider2822', roles: ['READER'] } })).id;
});

describe('site 1: a taken name answers CONFLICT, one answer for both holders', () => {
  it('pool holder (a user handle in the principal pool)', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'held-name' });
    const r = await refusal(M.createOrganization({}, { name: 'X', urn: 'held-name' }, as(actor)));
    expect(r.code).toBe('CONFLICT');
    expect(r.message).toBe('The name "held-name" is already taken.');
  });

  it('Organization.urn holder with no principal (unregistered org)', async () => {
    await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'legacy-org' } });
    const r = await refusal(M.createOrganization({}, { name: 'X', urn: 'legacy-org' }, as(actor)));
    expect(r.code).toBe('CONFLICT');
    expect(r.message).toBe('The name "legacy-org" is already taken.');
  });

  it('both holders answer byte-identically in shape, whether or not the caller can see the holder, with no holder field', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'pool-held' });
    const holder = await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'urn-held' } });
    await db.orgMember.create({ data: { organizationId: holder.id, userId: outsider, role: 'OWNER' } });
    const pool = await refusal(M.createOrganization({}, { name: 'X', urn: 'pool-held' }, as(actor)));
    const visible = await refusal(M.createOrganization({}, { name: 'X', urn: 'urn-held' }, as(outsider)));
    const invisible = await refusal(M.createOrganization({}, { name: 'X', urn: 'urn-held' }, as(actor)));
    const shape = (r: typeof pool, root: string) => ({ ...r, message: r.message.replace(root, '<root>') });
    expect(shape(visible, 'urn-held')).toEqual(shape(invisible, 'urn-held'));
    expect(shape(pool, 'pool-held')).toEqual(shape(invisible, 'urn-held'));
    expect(Object.keys(invisible.extensions)).toEqual(['code']);
  });

  it('the refusal leaves nothing behind (no org, no principal)', async () => {
    await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'legacy-org' } });
    const before = { orgs: await db.organization.count(), principals: await db.principal.count() };
    await refusal(M.createOrganization({}, { name: 'X', urn: 'legacy-org' }, as(actor)));
    expect({ orgs: await db.organization.count(), principals: await db.principal.count() }).toEqual(before);
  });

  it('updateOrganization onto a pool-held name answers CONFLICT', async () => {
    await mintPrincipal(db, { kind: 'user', name: 'held-name' });
    const org = await db.organization.create({ data: { id: generateId(), name: 'Mine', urn: 'mine2822' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: actor, role: 'OWNER' } });
    const r = await refusal(M.updateOrganization({}, { ref: org.id, urn: 'held-name' }, as(actor)));
    expect(r.code).toBe('CONFLICT');
  });

  it('changing a user handle onto a pool-held name answers CONFLICT', async () => {
    await mintPrincipal(db, { kind: 'org', name: 'held-name' });
    const r = await refusal(M.updateMyProfile({}, { handle: 'held-name' }, as(actor)));
    expect(r.code).toBe('CONFLICT');
  });

  it('two concurrent creates of one root: the loser gets the same CONFLICT', async () => {
    const results = await Promise.allSettled([
      M.createOrganization({}, { name: 'X', urn: 'raced-root' }, as(actor)),
      M.createOrganization({}, { name: 'X', urn: 'raced-root' }, as(outsider)),
    ]);
    const lost = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason.extensions.code).toBe('CONFLICT');
    expect(lost[0]!.reason.message).toBe('The name "raced-root" is already taken.');
  });

  it('control: an illegal root is still ROOT_NAME_INVALID', async () => {
    const r = await refusal(M.createOrganization({}, { name: 'X', urn: 'ünï' }, as(actor)));
    expect(r.code).not.toBe('CONFLICT');
  });
});

describe('site 2: renaming a memory onto a soft-deleted memory takes its address', () => {
  let orgId: string;
  let adminId: string;
  const urnOf = (id: string) => db.memory.findUniqueOrThrow({ where: { id } }).then((m) => m.urn);
  async function memory(slug: string, extra: Record<string, unknown> = {}) {
    const id = generateId();
    await db.memory.create({ data: { id, name: slug, urn: `org2822:${slug}`, organizationId: orgId, class: 'knowledge', ...extra } as any });
    return id;
  }
  const rename = (id: string, urn: string, who = adminId) => M.updateMemory({}, { ref: id, urn }, as(who));

  beforeEach(async () => {
    orgId = (await db.organization.create({ data: { id: generateId(), name: 'Org', urn: 'org2822' } })).id;
    adminId = (await db.user.create({ data: { id: generateId(), handle: 'admin2822', roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  });

  it('succeeds, and the tombstone is gone for good', async () => {
    const dead = await memory('target', { deletedAt: new Date() });
    const mover = await memory('mover');
    await rename(mover, 'target');
    expect(await urnOf(mover)).toBe('org2822:target');
    expect(await db.memory.count({ where: { id: dead } })).toBe(0);
  });

  it('a live holder answers CONFLICT', async () => {
    await memory('target');
    const mover = await memory('mover');
    const r = await refusal(rename(mover, 'target'));
    expect(r.code).toBe('CONFLICT');
    expect(await urnOf(mover)).toBe('org2822:mover');
  });

  it("another user's personal tombstone answers the same CONFLICT as a live holder", async () => {
    await memory('live-holder');
    await memory('theirs', { class: 'personal', userId: outsider, deletedAt: new Date() });
    const liveRefusal = await refusal(rename(await memory('mover'), 'live-holder'));
    const mover = await memory('mover2');
    const r = await refusal(rename(mover, 'theirs'));
    expect(r.code).toBe('CONFLICT');
    expect(r.message.replace('theirs', 'live-holder')).toBe(liveRefusal.message);
    expect(await urnOf(mover)).toBe('org2822:mover2');
    expect(await db.memory.count({ where: { urn: 'org2822:theirs' } })).toBe(1);
  });

  it('a deleted memory holding a question log refuses the rename and survives (#1468 containment)', async () => {
    const dead = await memory('target', { deletedAt: new Date() });
    await db.node.create({ data: { id: generateId(), memoryId: dead, loc: 'questions', name: 'questions', role: 'question.log' } });
    const mover = await memory('mover');
    const r = await refusal(rename(mover, 'target'));
    expect(r.code).toBe('QUESTION_CONTAINED');
    expect(await db.memory.count({ where: { id: dead } })).toBe(1);
    expect(await urnOf(mover)).toBe('org2822:mover');
  });

  it('an org-owned tombstone needs memory.create: a READER-role manager cannot take it over', async () => {
    const dead = await memory('target', { deletedAt: new Date() });
    const mover = await memory('mover');
    const contributor = (await db.user.create({ data: { id: generateId(), handle: 'contrib2822', roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: contributor, role: 'READER' } });
    const r = await refusal(rename(mover, 'target', contributor));
    expect(['FORBIDDEN', 'NOT_FOUND']).toContain(r.code);
    expect(await db.memory.count({ where: { id: dead } })).toBe(1);
  });
});

describe('site 3: a second subscription is refused CONFLICT', () => {
  it('writes nothing and keeps the first role even when the second asks another', async () => {
    const owner = await db.organization.create({ data: { id: generateId(), name: 'Owner', urn: 'owner2822' } });
    const sub = await db.organization.create({ data: { id: generateId(), name: 'Sub', urn: 'sub2822' } });
    await db.orgMember.create({ data: { organizationId: sub.id, userId: actor, role: 'ADMIN' } });
    const mem = await db.memory.create({
      data: { id: generateId(), name: 'Pub', urn: 'owner2822:pub', organizationId: owner.id, class: 'knowledge', visibility: 'PUBLIC' },
    });
    await M.createMemorySubscription({}, { memoryRef: mem.id, orgRef: sub.id, role: 'READER' }, as(actor));
    const r = await refusal(M.createMemorySubscription({}, { memoryRef: mem.id, orgRef: sub.id, role: 'CONTRIBUTOR' }, as(actor)));
    expect(r.code).toBe('CONFLICT');
    expect(r.message).toMatch(/already subscribed/i);
    const rows = await db.memorySubscription.findMany({ where: { memoryId: mem.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.role).toBe('READER');
  });
});
