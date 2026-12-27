/**
 * #8701 (#1734 acceptance 7; hrn:node:hadronmemory.com:specs:cor:acl:010:01 R2): a platform ADMIN with no other claim,
 * asking `effectiveAccess` about THEMSELVES on a memory a person owns. On a knowledge or group memory the answer is
 * manage without read or write, carried by the PLATFORM_ROLE grant: the same answer the owner gets when auditing the
 * admin (platformAdminUserOwned1734.test.ts). A personal or private memory of another person, a chat holding, and a
 * node in a memory the admin manages stay NOT_FOUND, the same answer as a missing one
 * (hrn:node:hadronmemory.com:specs:cor:acl:060:01, hrn:node:hadronmemory.com:specs:cor:acl:010:02). Opening the record
 * (`memory(ref)`, opened only as its metadata record since #8700) and every content read stay closed. Never under impersonation, as a run or as an App key, and never on
 * a token role the stored user no longer holds.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { RUN_CLIENT_PREFIX } from '../../modules/auth/lib/auth/runPrincipal.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { isMetadataOnlyRecord } from '../../modules/core/lib/auth/metadataOnlyRecord.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

type Row = { id: string };
let lee: Row, pat: Row, kim: Row, org: Row;
let K: Row, G: Row, P: Row;

const as = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, userId: u.id, roles, ...over }) as Context;
const asPat = (over: Partial<Context> = {}) => as(pat, ['ADMIN'], over);
const mem = (slug: string) => `hrn:mem:lee8701:${slug}`;
const audit = (resource: string, c: Context, user = pat.id) => Q.effectiveAccess({}, { user, resource }, c);
const auditMany = (resources: string[], c: Context, user = pat.id) => Q.effectiveAccesses({}, { user, resources }, c);

/** The refusal's message and extensions; a pass fails the test, and so does a programming error. */
async function refusal(call: Promise<unknown>): Promise<{ message: string; extensions: unknown }> {
  try {
    await call;
  } catch (e) {
    if (e instanceof GraphQLError) return { message: e.message, extensions: e.extensions };
    throw e;
  }
  throw new Error('expected a refusal, but the call passed');
}
const NOT_FOUND = { message: 'Resource not found', extensions: { code: 'NOT_FOUND', subject: 'resource' } };
const MANAGE_ONLY = { canRead: false, canWrite: false, canManage: true, canDelete: true };

async function memory(cls: string, slug: string, over: Record<string, unknown> = {}): Promise<Row> {
  const strict = cls === 'personal' || cls === 'private';
  return db.memory.create({
    data: {
      name: slug, urn: `lee8701:${slug}`, class: cls as never, ownerUserId: lee.id, userId: strict ? lee.id : null,
      visibility: cls === 'knowledge' ? 'ORGANIZATION' : cls === 'group' ? 'GROUP' : null, createdBy: lee.id, ...over,
    } as never,
    select: { id: true },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const user = (k: number, name: string, roles: string[]) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `${name}-${n}`, handle: `${name}8701`, roles: roles as never }, select: { id: true } });
  lee = await user(91, 'lee', ['READER']);
  pat = await user(92, 'pat', ['ADMIN']);
  kim = await user(93, 'kim', ['READER']);
  org = await db.organization.create({ data: { name: 'Org', urn: `org8701-${n}.example` }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: kim.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', visibility: 'PUBLIC' }, as(kim));
  K = await memory('knowledge', 'k');
  G = await memory('group', 'g');
  await db.memoryMember.create({ data: { memoryId: G.id, userId: lee.id, role: 'owner' } });
  P = await memory('personal', 'p');
  await memory('private', 'v');
  await memory('knowledge', 'h', { userMemoryOfAgentId: agent.id });
  for (const m of [K, P]) await db.node.create({ data: { memoryId: m.id, loc: 'a', name: 'A', content: 'secret', createdBy: lee.id } as never });
});

describe('the admin asks about themselves', () => {
  it('on a knowledge or group memory a person owns: manage without read or write, from the platform role alone', async () => {
    for (const ref of [mem('k'), mem('g')]) {
      const seen = await audit(ref, asPat());
      expect(seen).toMatchObject(MANAGE_ONLY);
      expect(seen.grants.map((g: { source: string }) => g.source)).toEqual(['PLATFORM_ROLE']);
    }
  });

  it('a platform OWNER gets the same answer', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['OWNER'] as never } });
    const seen = await audit(mem('k'), as(pat, ['OWNER']));
    expect(seen).toMatchObject(MANAGE_ONLY);
    expect(seen.grants).toEqual([expect.objectContaining({ source: 'PLATFORM_ROLE', role: 'OWNER' })]);
  });

  it('gets the same answer the owner gets when auditing the admin', async () => {
    for (const ref of [mem('k'), mem('g')]) {
      const own = await audit(ref, asPat());
      const byOwner = await audit(ref, as(lee));
      expect({ ...own, user: undefined }).toEqual({ ...byOwner, user: undefined });
    }
  });

  it('on a personal or private memory of another person, and on a chat holding: NOT_FOUND, as for a missing one', async () => {
    const missing = await refusal(audit(mem('nothing-here'), asPat()));
    expect(missing).toEqual(NOT_FOUND);
    for (const ref of [mem('p'), mem('v'), mem('h')]) expect([ref, await refusal(audit(ref, asPat()))]).toEqual([ref, missing]);
  });

  it('on an App or system memory a person owns: NOT_FOUND, outside this rule', async () => {
    const app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee8701:l' }, select: { id: true } });
    await memory('app', 'appmem', { appId: app.id, visibility: null });
    await memory('system', 'sysmem', { visibility: null });
    for (const ref of [mem('appmem'), mem('sysmem')]) expect([ref, await refusal(audit(ref, asPat()))]).toEqual([ref, NOT_FOUND]);
  });

  it('on a node of a memory they manage: NOT_FOUND, content stays closed', async () => {
    expect(await refusal(audit('hrn:node:lee8701:k:a', asPat()))).toEqual(NOT_FOUND);
    expect(await refusal(audit('hrn:node:lee8701:p:a', asPat()))).toEqual(NOT_FOUND);
  });

  it('the content stays closed: memory(ref) opens only the metadata record (#8700, QAES = a), node(ref) answers null', async () => {
    // Before #8700 memory(ref) answered null here; QAES = a opens the metadata record (platformAdminMetadataRecord8700.test.ts).
    expect(isMetadataOnlyRecord(await Q.memory({}, { ref: mem('k') }, asPat()))).toBe(true);
    expect(await Q.node({}, { ref: 'lee8701:k:a' }, asPat())).toBeNull();
  });

  it('the list form answers each entry as the single form does', async () => {
    const answers = await auditMany([mem('k'), mem('p'), mem('g'), mem('v'), mem('h'), mem('nothing-here')], asPat());
    expect(answers).toHaveLength(6);
    expect(answers[0]).toMatchObject(MANAGE_ONLY);
    expect(answers[2]).toMatchObject(MANAGE_ONLY);
    expect([answers[1], answers[3], answers[4], answers[5]]).toEqual([null, null, null, null]);
  });
});

describe('#8773: the contrasts the first pins left open', () => {
  it('an admin who also holds a real claim gets the UNION of the two, not the manage-only answer alone', async () => {
    // Pat is a MEMBER of Lee's App, so the App's team space (a user-owned app-class memory) admits Pat read and write
    // (#1764); the platform role adds manage. The answer carries both grants, and the claim's capabilities survive.
    const app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee8701:l' }, select: { id: true } });
    await db.appMember.create({ data: { appId: app.id, userId: pat.id, role: 'member' } });
    await memory('app', 'team', { appId: app.id, visibility: null });
    const seen = await audit(mem('team'), asPat());
    expect(seen.grants.map((g: { source: string }) => g.source).sort()).toEqual(['APP_MEMBER', 'PLATFORM_ROLE']);
    expect(seen).toMatchObject({ canRead: true, canWrite: true, canManage: true });
    // The same person without the platform role is the claim alone: no manage.
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] as never } });
    const claimOnly = await audit(mem('team'), as(pat));
    expect(claimOnly.grants.map((g: { source: string }) => g.source)).toEqual(['APP_MEMBER']);
    expect(claimOnly).toMatchObject({ canRead: true, canWrite: true, canManage: false });
  });

  it('person-owned and organization-owned side by side: the manage-only answer depends on a PERSON owning the memory', async () => {
    const orgK = await memory('knowledge', 'ok', { ownerUserId: null, organizationId: org.id });
    const orgG = await memory('group', 'og', { ownerUserId: null, organizationId: org.id });
    for (const ref of [mem('k'), mem('g')]) expect([ref, await audit(ref, asPat())]).toEqual([ref, expect.objectContaining(MANAGE_ONLY)]);
    // An organization-owned memory is the platform role's bypass: full read, write and manage, not the manage-only subset.
    for (const [ref, row] of [[mem('ok'), orgK], [mem('og'), orgG]] as const) {
      expect(row.id).toBeTruthy();
      const seen = await audit(ref, asPat());
      expect([ref, seen]).toEqual([ref, expect.objectContaining({ canRead: true, canWrite: true, canManage: true })]);
      expect(seen.grants.map((g: { source: string }) => g.source)).toEqual(['PLATFORM_ROLE']);
    }
  });

  it('a chat and an asset of the memory, asked directly: NOT_FOUND, as the node is', async () => {
    const chat = await db.node.create({ data: { memoryId: K.id, loc: 'chats:c1', name: 'C', content: 'secret', createdBy: lee.id } as never, select: { id: true } });
    const assetId = generateId();
    await db.asset.create({ data: { id: assetId, memoryId: K.id, filename: 's.txt', mimeType: 'text/plain', sizeBytes: 1, storageKey: `k/${assetId}.txt`, scanStatus: 'CLEAN' } });
    const probes = ['hrn:node:lee8701:k:chats:c1', `hrn:asset:lee8701:k:assets:${assetId}`, chat.id, assetId];
    for (const ref of probes) expect([ref, await refusal(audit(ref, asPat()))]).toEqual([ref, NOT_FOUND]);
    // The memory itself, asked in the same call, still answers manage.
    expect(await auditMany([mem('k'), ...probes], asPat())).toEqual([expect.objectContaining(MANAGE_ONLY), null, null, null, null]);
  });
});

describe('only as themselves, on the role they hold now', () => {
  it('not under impersonation', async () => {
    const imp = asPat({ impersonation: { orgId: org.id, actorUserId: kim.id, sessionId: 's' } as never });
    expect((await refusal(audit(mem('k'), imp))).extensions).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('not as a run', async () => {
    expect(await refusal(audit(mem('k'), asPat({ clientId: `${RUN_CLIENT_PREFIX}r` } as never)))).toEqual(NOT_FOUND);
  });

  it('not through an App or an App key, alone or carrying the admin as its user', async () => {
    const app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee8701:l' }, select: { id: true } });
    const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) }, select: { id: true } });
    const keyAlone = { db, appId: app.id, appKeyId: key.id, roles: [] } as unknown as Context;
    expect(await refusal(audit(mem('k'), keyAlone))).toEqual(NOT_FOUND);
    // The same self-audit as the plain admin call that answers manage above, but through the App: it must not.
    for (const over of [{ appId: app.id, appKeyId: key.id }, { appId: app.id }]) {
      expect([over, await refusal(audit(mem('k'), asPat(over as never)))]).toEqual([over, NOT_FOUND]);
    }
  });

  it('not on a token that still says ADMIN after the stored role was taken away', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] as never } });
    expect(await refusal(audit(mem('k'), asPat()))).toEqual(NOT_FOUND);
  });

  it('a reader asking about themselves still gets NOT_FOUND', async () => {
    expect(await refusal(audit(mem('k'), as(kim), kim.id))).toEqual(NOT_FOUND);
  });

  it('not through a worker session credential that does not reach the memory', async () => {
    expect(await refusal(audit(mem('k'), asPat({ workerCredential: { id: generateId() } } as never)))).toEqual(NOT_FOUND);
  });

  it('about themselves only: asking about the owner, another person or another platform admin stays NOT_FOUND', async () => {
    const ann = await db.user.create({ data: { githubId: 94_000_000 + Math.floor(Math.random() * 1_000_000), githubUsername: `ann-${generateId()}`, handle: 'ann8701', roles: ['ADMIN'] as never }, select: { id: true } });
    for (const subject of [lee.id, kim.id, ann.id]) expect([subject, await refusal(audit(mem('k'), asPat(), subject))]).toEqual([subject, NOT_FOUND]);
  });
});
