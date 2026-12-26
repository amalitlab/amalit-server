/**
 * #8701: `effectiveAccess` for a platform ADMIN with no other claim, asking about THEMSELVES, on a memory a person owns
 * (hrn:node:hadronmemory.com:specs:cor:acl:010:01 R2, cor:acl:060:01, cor:acl:010:02). On a knowledge or group memory the
 * answer resolves the resource and reports manage (and delete) without read or write, carrying the `PLATFORM_ROLE` grant;
 * it used to answer NOT_FOUND, because the record gate the audit asks does not open a user-owned record for the role.
 * What stays as it was: another user's personal and private memory, a per-user chat holding, a node, and `memory(ref:)`
 * (all missing or null, indistinguishable from an absent one); and nothing opens under impersonation, as an App key, as a
 * run, or for an ordinary reader or an org ADMIN.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { RUN_CLIENT_PREFIX } from '../../modules/auth/lib/auth/runPrincipal.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

type Row = { id: string };
let lee: Row, pat: Row, kim: Row, orgAdmin: Row, org: Row & { urn: string };
let K: Row, G: Row, P: Row, V: Row, H: Row;

const as = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, workerCredential: null, userId: u.id, roles, ...over }) as Context;
const asPat = (over: Partial<Context> = {}) => as(pat, ['ADMIN'], over);
const audit = (who: Row, resource: string, caller: Context) => Q.effectiveAccess({}, { user: who.id, resource }, caller);

/** What a rejected call looked like: code, message and extensions, for a comparison with the answer for an absent resource. */
async function refusal(call: Promise<unknown>): Promise<{ code: unknown; message: string; extensions: unknown }> {
  try {
    await call;
  } catch (e) {
    if (e instanceof GraphQLError) return { code: e.extensions?.code, message: e.message, extensions: e.extensions };
    throw e;
  }
  throw new Error('expected a refusal, but the call passed');
}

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
  orgAdmin = await user(94, 'orgadmin', ['READER']);
  org = await db.organization.create({ data: { name: 'Dest', urn: `dest8701-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  K = await memory('knowledge', 'k');
  G = await memory('group', 'g');
  await db.memoryMember.create({ data: { memoryId: G.id, userId: lee.id, role: 'owner' } });
  P = await memory('personal', 'p');
  V = await memory('private', 'v');
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent', visibility: 'PUBLIC' }, as(orgAdmin));
  H = await memory('knowledge', 'holding', { userMemoryOfAgentId: agent.id, createdBy: lee.id });
  await db.node.create({ data: { memoryId: K.id, loc: 'a', name: 'A', content: 'secret of K', createdBy: lee.id } as never });
});

describe('#8701 the admin asking about themselves on a user-owned knowledge or group memory', () => {
  // Kills: the record gate's NOT_FOUND on a user-owned record, which hid the manage the role holds.
  it.each([['knowledge', 'k'], ['group', 'g']])('%s: resolves, manage and delete without read or write, the PLATFORM_ROLE grant', async (_cls, slug) => {
    const seen = await audit(pat, `hrn:mem:lee8701:${slug}`, asPat());
    expect(seen).toMatchObject({ canRead: false, canWrite: false, canManage: true, canDelete: true });
    expect(seen.grants.map((g: { source: string; role: string }) => `${g.source}:${g.role}`)).toEqual(['PLATFORM_ROLE:ADMIN']);
  });

  it('the list form agrees: an entry for K and G, a null for P and V', async () => {
    const out = await Q.effectiveAccesses({}, { user: pat.id, resources: ['hrn:mem:lee8701:k', 'hrn:mem:lee8701:p', 'hrn:mem:lee8701:g', 'hrn:mem:lee8701:v'] }, asPat());
    expect(out.map((e: unknown) => e !== null)).toEqual([true, false, true, false]);
    expect(out[0]).toMatchObject({ canRead: false, canWrite: false, canManage: true });
  });

  it('an OWNER role reads the same, naming OWNER', async () => {
    const boss = await db.user.create({ data: { githubId: 95_000_000 + Math.floor(Math.random() * 1_000_000), githubUsername: `boss-${generateId()}`, handle: `boss${Math.floor(Math.random() * 1e6)}`, roles: ['OWNER'] as never }, select: { id: true } });
    const seen = await audit(boss, 'hrn:mem:lee8701:k', as(boss, ['OWNER']));
    expect(seen.grants.map((g: { role: string }) => g.role)).toEqual(['OWNER']);
    expect(seen).toMatchObject({ canRead: false, canWrite: false, canManage: true });
  });
});

describe('#8701 what stays missing, indistinguishable from an absent memory', () => {
  // Kills: the opening widening to personal, private or a per-user holding; or an answer that tells them apart.
  it.each([['personal', 'p'], ['private', 'v'], ['a per-user chat holding', 'holding']])('another user\'s %s memory answers as an absent one', async (_what, slug) => {
    const absent = await refusal(audit(pat, 'hrn:mem:lee8701:no-such-memory', asPat()));
    expect(absent.code).toBe('NOT_FOUND');
    expect(await refusal(audit(pat, `hrn:mem:lee8701:${slug}`, asPat()))).toEqual(absent);
  });

  it('a user-owned App-class memory (neither knowledge nor group) is not opened either', async () => {
    const app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L2', urn: 'lee8701:l2' }, select: { id: true } });
    const team = await memory('app', 'team', { appId: app.id });
    const absent = await refusal(audit(pat, 'hrn:mem:lee8701:no-such-memory', asPat()));
    expect(await refusal(audit(pat, `hrn:mem:lee8701:${'team'}`, asPat()))).toEqual(absent);
    expect(team.id).toBeTruthy();
  });

  it('a node of K is not opened, and memory(ref:) stays null (QAES is #8700)', async () => {
    const absent = await refusal(audit(pat, 'hrn:node:lee8701:no-such-memory:a', asPat()));
    expect(await refusal(audit(pat, 'hrn:node:lee8701:k:a', asPat()))).toEqual(absent);
    expect(await Q.node({}, { ref: 'lee8701:k:a' }, asPat())).toBeNull();
    expect(await Q.memory({}, { ref: 'hrn:mem:lee8701:k' }, asPat())).toBeNull();
  });

  it('the admin asking about ANOTHER subject on K is not admitted by this change', async () => {
    const absent = await refusal(audit(lee, 'hrn:mem:lee8701:no-such-memory', asPat()));
    expect(await refusal(audit(lee, 'hrn:mem:lee8701:k', asPat()))).toEqual(absent);
  });
});

describe('#8701 only the role, only as themselves', () => {
  // Kills: the role check dropped, or the shapes the delete gate excludes (impersonation, an App key, a run) let in.
  it('an ordinary reader and an org ADMIN who is not a platform admin get NOT_FOUND', async () => {
    const absent = await refusal(audit(kim, 'hrn:mem:lee8701:no-such-memory', as(kim)));
    expect(await refusal(audit(kim, 'hrn:mem:lee8701:k', as(kim)))).toEqual(absent);
    const absentAdmin = await refusal(audit(orgAdmin, 'hrn:mem:lee8701:no-such-memory', as(orgAdmin)));
    expect(await refusal(audit(orgAdmin, 'hrn:mem:lee8701:k', as(orgAdmin)))).toEqual(absentAdmin);
  });

  it('under impersonation the audit stays refused', async () => {
    const impersonated = asPat({ impersonation: { orgId: org.id, actorUserId: kim.id, sessionId: 's' } as never });
    expect((await refusal(audit(pat, 'hrn:mem:lee8701:k', impersonated))).code).toBe('FORBIDDEN');
  });

  it('as a run principal the admin role opens nothing', async () => {
    const run = asPat({ clientId: `${RUN_CLIENT_PREFIX}${generateId()}` });
    const absent = await refusal(audit(pat, 'hrn:mem:lee8701:no-such-memory', run));
    expect(await refusal(audit(pat, 'hrn:mem:lee8701:k', run))).toEqual(absent);
  });

  it('as a pure App key (no user) the audit is refused or missing, never an answer', async () => {
    const app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee8701:l' }, select: { id: true } });
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: generateId(), keyPreview: 'abcd' }, select: { id: true } });
    const caller = { db, workerCredential: null, appId: app.id, appKeyId: key.id, roles: [] } as unknown as Context;
    expect(['FORBIDDEN', 'NOT_FOUND']).toContain((await refusal(audit(pat, 'hrn:mem:lee8701:k', caller))).code);
  });

  it('the owner still audits the admin, and the answer is unchanged', async () => {
    const seen = await audit(pat, 'hrn:mem:lee8701:k', as(lee));
    expect(seen).toMatchObject({ canRead: false, canWrite: false, canManage: true, canDelete: true });
  });
});
