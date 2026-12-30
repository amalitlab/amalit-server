/**
 * #2819: a memory create/clone/extract onto a URN a live memory already holds
 * is a typed refusal, not INTERNAL_SERVER_ERROR (cor:api:260:01 masks a plain
 * Error). The refusal is the same whoever holds the URN: no holder fields.
 * hadron-internal#71: that refusal is MEMORY_NAME_UNAVAILABLE (it was CONFLICT), and
 * its message names no URN; the full matrix is resolvers.memoryNameUnavailable71.test.ts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds } from './resolvers.helpers.js';

const orgUrn = 'conflict-2819';
let orgId: string;
let userId: string;
let otherId: string;

const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['ADMIN'] });
const M = resolvers.Mutation as any;

/** The refusal exactly as a client would see it: code, message, extensions. */
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e: any) {
    return { name: e.name, message: e.message, extensions: e.extensions };
  }
  throw new Error('expected a refusal');
};

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: orgUrn, urn: orgUrn } });
  orgId = org.id;
  const user = await db.user.create({
    data: { id: generateId(), githubId: 28191, githubUsername: 'c-admin', handle: 'cadmin', roles: ['ADMIN'] },
  });
  userId = user.id;
  const other = await db.user.create({
    data: { id: generateId(), githubId: 28192, githubUsername: 'c-other', handle: 'cother', roles: ['READER'] },
  });
  otherId = other.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: otherId, role: 'CONTRIBUTOR' } });
});

// #5203 S3 (cor:urn:010:01): a DERIVED slug never refuses, it iterates; the refusal below is the answer to a
// SUPPLIED slug a live memory holds, so these cases pass `slug` explicitly. A same-name create without one iterates.
/** The one refusal for a held address (hadron-internal#71). */
const UNAVAILABLE = { code: 'MEMORY_NAME_UNAVAILABLE' };
const UNAVAILABLE_MESSAGE = 'That name can\'t be used for a memory here. Choose another one.';

describe('already-existing memory URN is a typed refusal (#2819)', () => {
  it('a. createMemory twice in an org: MEMORY_NAME_UNAVAILABLE, naming no URN', async () => {
    await M.createMemory({}, { orgRef: orgId, name: 'Probe Yed', vectorIndexEnabled: false }, ctx());
    const r = await refusal(M.createMemory({}, { orgRef: orgId, name: 'Probe Yed', slug: 'probe-yed', vectorIndexEnabled: false }, ctx()));
    expect(r.extensions).toEqual(UNAVAILABLE);
    expect(r.message).toBe(UNAVAILABLE_MESSAGE);
    // The same name with no slug supplied iterates instead (#5203 S3).
    const derived = await M.createMemory({}, { orgRef: orgId, name: 'Probe Yed', vectorIndexEnabled: false }, ctx());
    expect(derived.urn).toBe(`${orgUrn}:probe-yed-2`);
  });

  it('b. createMemory twice user-owned: MEMORY_NAME_UNAVAILABLE', async () => {
    const args = { name: 'Mine', memoryClass: 'private' };
    await M.createMemory({}, args, ctx());
    const r = await refusal(M.createMemory({}, { ...args, slug: 'mine' }, ctx()));
    expect(r.extensions).toEqual(UNAVAILABLE);
    expect(r.message).toBe(UNAVAILABLE_MESSAGE);
    // The same name with no slug supplied iterates instead (#5203 S3).
    expect((await M.createMemory({}, args, ctx())).urn).toBe('cadmin:mine-2');
  });

  it('c1. cloneMemory onto an existing memory URN: MEMORY_NAME_UNAVAILABLE', async () => {
    const src = await M.createMemory({}, { orgRef: orgId, name: 'src', vectorIndexEnabled: false }, ctx());
    await M.createMemory({}, { orgRef: orgId, name: 'taken', vectorIndexEnabled: false }, ctx());
    const r = await refusal(M.cloneMemory({}, { ref: src.id, targetUrn: `hrn:mem:${orgUrn}:taken` }, ctx()));
    expect(r.extensions).toEqual(UNAVAILABLE);
  });

  it('c2. extractParentNodeToMemory onto an existing memory URN: MEMORY_NAME_UNAVAILABLE', async () => {
    const src = await M.createMemory({}, { orgRef: orgId, name: 'esrc', vectorIndexEnabled: false }, ctx());
    const parent = await db.node.create({
      data: { id: generateId(), memoryId: src.id, loc: 'sec', name: 'Sec', content: 'x' },
    });
    await db.node.create({
      data: { id: generateId(), memoryId: src.id, loc: 'sec:child', name: 'Child', content: 'y' },
    });
    await M.createMemory({}, { orgRef: orgId, name: 'etaken', vectorIndexEnabled: false }, ctx());
    const r = await refusal(
      M.extractParentNodeToMemory({}, { parentRef: parent.id, targetUrn: `hrn:mem:${orgUrn}:etaken` }, ctx()),
    );
    expect(r.extensions).toEqual(UNAVAILABLE);
  });

  it('d. oracle: the response is identical for a holder the caller can see and one they cannot', async () => {
    // The caller (org admin) can see their own memory; another member's
    // private memory in the same org is not visible to them.
    await M.createMemory({}, { orgRef: orgId, name: 'visible', vectorIndexEnabled: false }, ctx());
    const hiddenHolder = await db.memory.create({
      data: {
        id: generateId(), name: 'hidden', urn: `${orgUrn}:hidden`, organizationId: orgId,
        userId: otherId, class: 'private',
      },
    });
    // Premise: the holder really is invisible to this caller.
    expect(await getAccessibleMemoryIds(ctx(), hiddenHolder.id)).toEqual([]);
    const attempt = (name: string) => M.createMemory({}, { orgRef: orgId, name, slug: name, vectorIndexEnabled: false }, ctx());
    const v = await refusal(attempt('visible'));
    const h = await refusal(attempt('hidden'));
    expect(v.extensions).toEqual(UNAVAILABLE);
    expect(h.extensions).toEqual(v.extensions);
    expect(Object.keys(h.extensions ?? {}).sort()).toEqual(['code']);
    // hadron-internal#71: the messages are now equal outright, with no slug to mask.
    expect(h.message).toBe(v.message);
    expect(h.message).toBe(UNAVAILABLE_MESSAGE);
  });

  it('e. a soft-deleted memory at a SUPPLIED slug is still reclaimed; a derived slug skips it (#5203 S3)', async () => {
    const first = await M.createMemory({}, { orgRef: orgId, name: 'gone', vectorIndexEnabled: false }, ctx());
    await db.memory.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    const derived = await M.createMemory({}, { orgRef: orgId, name: 'gone', vectorIndexEnabled: false }, ctx());
    expect(derived.urn).toBe(`${orgUrn}:gone-2`);
    expect(await db.memory.findUnique({ where: { id: first.id } })).not.toBeNull();
    const again = await M.createMemory({}, { orgRef: orgId, name: 'gone', slug: 'gone', vectorIndexEnabled: false }, ctx());
    expect(again.urn).toBe(`${orgUrn}:gone`);
  });
});
