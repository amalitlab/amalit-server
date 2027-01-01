/**
 * #2822 (QIG, QIH, QII = A): three "name already held" answers are typed `CONFLICT`, never an internal error.
 * hrn:node:hadronmemory.com:specs:cor:api:260:01 (site 1), hrn:node:hadronmemory.com:specs:cor:dmo:010:04 (site 2),
 * hrn:node:hadronmemory.com:specs:cor:dmo:060:09 (site 3).
 * Site 2 since hadron-internal#71: a rename onto a held address answers MEMORY_NAME_UNAVAILABLE, not CONFLICT.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { pendingEdgeStableTargetKey, reconcilePendingEdgeCount } from '../../../lib/pendingEdgePromotion.js';
import { mintPrincipal } from '../../../../auth/lib/principal/mintPrincipal.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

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

  it('updateOrganization onto an Organization.urn held by an org with no principal answers CONFLICT, changing nothing', async () => {
    await db.organization.create({ data: { id: generateId(), name: 'Old', urn: 'legacy-held' } });
    const org = await db.organization.create({ data: { id: generateId(), name: 'Mine', urn: 'mine2822b' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: actor, role: 'OWNER' } });
    const before = { orgs: await db.organization.findUniqueOrThrow({ where: { id: org.id } }), principals: await db.principal.count() };
    const r = await refusal(M.updateOrganization({}, { ref: org.id, urn: 'legacy-held' }, as(actor)));
    expect(r.code).toBe('CONFLICT');
    expect(r.message).toBe('The name "legacy-held" is already taken.');
    const after = await db.organization.findUniqueOrThrow({ where: { id: org.id } });
    expect({ urn: after.urn, principalId: after.principalId }).toEqual({ urn: before.orgs.urn, principalId: before.orgs.principalId });
    expect(await db.principal.count()).toBe(before.principals);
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

  it('control: an illegal root keeps its URN parse refusal, not CONFLICT', async () => {
    const r = await refusal(M.createOrganization({}, { name: 'X', urn: 'ünï' }, as(actor)));
    // validateOrgRoot's UrnParseError, mapped to BAD_USER_INPUT at the GraphQL boundary: unchanged, and not a taken-name answer.
    expect(r.code).not.toBe('CONFLICT');
    expect(r.message).toMatch(/^Slug contains characters outside the allowed set/);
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

  it('a holder that commits after the pre-check: the unique violation on the rename write answers the same MEMORY_NAME_UNAVAILABLE (hadron-internal#71)', async () => {
    const mover = await memory('mover');
    // The pre-check reads the address as free; the write then loses to a holder that committed in between.
    const realHolderLookup = db.memory.findUnique.bind(db.memory);
    let raced: unknown;
    await db.memory.create({ data: { id: generateId(), name: 'dup', urn: 'org2822:dup-probe', organizationId: orgId, class: 'knowledge' } })
      .then(() => db.memory.create({ data: { id: generateId(), name: 'dup', urn: 'org2822:dup-probe', organizationId: orgId, class: 'knowledge' } }))
      .catch((e) => { raced = e; });
    expect((raced as { code?: string }).code).toBe('P2002'); // the real Prisma shape the mapping must recognize
    const racing = new Proxy(db, {
      get(target, key, recv) {
        if (key !== '$transaction') return Reflect.get(target, key, recv);
        return (fn: (tx: unknown) => unknown, ...rest: unknown[]) => (target.$transaction as any)((tx: any) => fn(new Proxy(tx, {
          get(t, k, r) {
            if (k !== 'memory') return Reflect.get(t, k, r);
            return new Proxy(t.memory, {
              get(m, mk, mr) {
                if (mk === 'findUnique') return (a: any) => (a?.where?.urn === 'org2822:free-looking' ? Promise.resolve(null) : realHolderLookup(a));
                if (mk === 'update') return () => Promise.reject(raced);
                return Reflect.get(m, mk, mr);
              },
            });
          },
        })), ...rest);
      },
    });
    const r = await refusal(M.updateMemory({}, { ref: mover, urn: 'free-looking' }, { db: racing, userId: adminId, roles: ['READER'] } as Context));
    expect(r.code).toBe('MEMORY_NAME_UNAVAILABLE');
    expect(r.message).toBe('That name can\'t be used for a memory here. Choose another one.');
    expect(await urnOf(mover)).toBe('org2822:mover');
  });

  it("the caller's own soft-deleted personal memory at the address is taken over", async () => {
    const dead = await memory('mine', { class: 'personal', userId: adminId, deletedAt: new Date() });
    const mover = await memory('mover');
    await rename(mover, 'mine');
    expect(await urnOf(mover)).toBe('org2822:mine');
    expect(await db.memory.count({ where: { id: dead } })).toBe(0);
  });

  it.each(['not a member', 'READER', 'CONTRIBUTOR'] as const)(
    'an org-anchored personal memory owner who is %s cannot take over an org-owned tombstone (memory.create)',
    async (membership) => {
      const owner = (await db.user.create({ data: { id: generateId(), handle: `own2822-${membership.toLowerCase().replace(/ /g, '')}`, roles: ['READER'] } })).id;
      if (membership !== 'not a member') await db.orgMember.create({ data: { organizationId: orgId, userId: owner, role: membership } });
      // requireMemoryManageAccess admits a personal memory's own user with no org-membership check: the only gate left is memory.create.
      const mover = await memory('mover', { class: 'personal', userId: owner });
      const dead = await memory('target', { deletedAt: new Date() });
      const r = await refusal(rename(mover, 'target', owner));
      // hadron-internal#254 (QAEO = A): refused with the one held-address refusal, no longer FORBIDDEN.
      expect(r.code).toBe('MEMORY_NAME_UNAVAILABLE');
      expect(await db.memory.count({ where: { id: dead } })).toBe(1);
      expect(await urnOf(mover)).toBe('org2822:mover');
    },
  );

  it('a takeover removes the pending edges aimed at the tombstone and repairs the source memory count after commit (#6474)', async () => {
    const dead = await memory('target', { deletedAt: new Date() });
    const aimed = await db.node.create({ data: { id: generateId(), memoryId: dead, loc: 'pas-010', name: 'pas-010' } });
    const source = await memory('source-mem');
    const from = await db.node.create({ data: { id: generateId(), memoryId: source, loc: 'src', name: 'src' } });
    for (const targetId of [aimed.id, pendingEdgeStableTargetKey(aimed.id)]) {
      await db.pendingEdge.create({ data: { id: generateId(), sourceId: from.id, targetId, name: 'cites' } });
    }
    await reconcilePendingEdgeCount(db, source);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).pendingEdgeCount).toBe(2);
    await rename(await memory('mover'), 'target');
    expect(await db.pendingEdge.count({ where: { sourceId: from.id } })).toBe(0);
    expect((await db.memory.findUniqueOrThrow({ where: { id: source } })).pendingEdgeCount, 'the source memory still counts the removed rows').toBe(0);
  });

  it('a live holder answers MEMORY_NAME_UNAVAILABLE, naming no URN (hadron-internal#71)', async () => {
    await memory('target');
    const mover = await memory('mover');
    const r = await refusal(rename(mover, 'target'));
    expect(r.code).toBe('MEMORY_NAME_UNAVAILABLE');
    expect(r.message).not.toContain('target');
    expect(await urnOf(mover)).toBe('org2822:mover');
  });

  it("another user's personal tombstone answers the same MEMORY_NAME_UNAVAILABLE as a live holder", async () => {
    await memory('live-holder');
    await memory('theirs', { class: 'personal', userId: outsider, deletedAt: new Date() });
    const liveRefusal = await refusal(rename(await memory('mover'), 'live-holder'));
    const mover = await memory('mover2');
    const r = await refusal(rename(mover, 'theirs'));
    expect(r.code).toBe('MEMORY_NAME_UNAVAILABLE');
    expect(r.message).toBe(liveRefusal.message);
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
