/**
 * #8600: `effectiveAccesses(user, resources)`, the list form of `effectiveAccess`. Each entry must be the single form's
 * answer for that resource, over every resource kind, memory class and caller shape below, with the single form's
 * refusals placed as follows (cor:acl:060:01, the list-form paragraph,
 * https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:specs:cor:acl:060:01; ruled in QAEB, answer A,
 * https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QAEB):
 *  - absent and unopenable: that entry is null, the same null for both;
 *  - a refusal about the caller (impersonation scope, caller gate): the whole call fails FORBIDDEN, one error whichever
 *    resource caused it;
 *  - an unknown subject: the whole call fails NOT_FOUND (subject: user);
 *  - over 200 resources: BAD_USER_INPUT before any work.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { createHash, randomBytes } from 'crypto';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { computeEffectiveAccess, createEffectiveAccessMemo, resolveResource, type Subject } from '../../../lib/auth/effectiveAccess.js';
import { EFFECTIVE_ACCESSES_MAX } from './resolvers.query.effectiveAccess.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';

const Q = resolvers.Query as unknown as {
  effectiveAccess: (p: unknown, a: { user: string; resource: string }, c: Context) => Promise<unknown>;
  effectiveAccesses: (p: unknown, a: { user: string; resources: string[] }, c: Context) => Promise<unknown[]>;
};
const ctx = (over: Partial<Context>): Context => ({ db, workerCredential: null, ...over }) as Context;
/** An impersonated session of `userId` in the seeded org, with every field of the context, so a new one does not compile away. */
function impersonating(userId: string): Context {
  const impersonation: NonNullable<Context['impersonation']> = {
    sessionId: 'imp-8600', actorUserId: platformAdmin, orgId, expiresAt: new Date(Date.now() + 3_600_000),
  };
  return ctx({ userId, roles: [], impersonation });
}

type Outcome = { ok: unknown } | { err: { message: string; extensions: unknown } };
const settle = async (p: () => Promise<unknown>): Promise<Outcome> => {
  try {
    return { ok: await p() };
  } catch (e) {
    const g = e as { message: string; extensions?: unknown };
    if (!g.extensions) throw e;
    return { err: { message: g.message, extensions: g.extensions } };
  }
};
const single = (user: string, resource: string, c: Context) => settle(() => Q.effectiveAccess(null, { user, resource }, c));
const list = (user: string, resources: string[], c: Context) => settle(() => Q.effectiveAccesses(null, { user, resources }, c));

const NOT_FOUND_RESOURCE = { message: 'Resource not found', extensions: { code: 'NOT_FOUND', subject: 'resource' } };
const FORBIDDEN = { message: 'Forbidden', extensions: { code: 'FORBIDDEN' } };

/**
 * The same-answer rule, stated once: the list fails FORBIDDEN exactly when some single answer is FORBIDDEN; otherwise
 * entry i is single answer i, and null exactly where the single form answers the resource NOT_FOUND.
 */
async function expectSameAnswer(user: string, refs: string[], c: Context): Promise<Outcome> {
  const singles: Outcome[] = [];
  for (const r of refs) singles.push(await single(user, r, c));
  const got = await list(user, refs, c);
  for (const s of singles) if ('err' in s && s.err.extensions && (s.err.extensions as { code: string }).code !== 'FORBIDDEN') expect(s.err).toEqual(NOT_FOUND_RESOURCE);
  if (singles.some((s) => 'err' in s && (s.err.extensions as { code: string }).code === 'FORBIDDEN')) {
    expect(got).toEqual({ err: FORBIDDEN });
  } else {
    expect(got).toEqual({ ok: singles.map((s) => ('ok' in s ? s.ok : null)) });
  }
  return got;
}

let orgId: string, otherOrgId: string;
let platformAdmin: string, reader: string, orgAdmin: string, outsider: string, participant: string;
let appId: string;
let workerCredential: NonNullable<Context['workerCredential']>;
let configIn: string, configOut: string;
const R = {
  sysInstalled: 'hrn:mem:o8600.test:sys-installed',
  sysLoose: 'hrn:mem:o8600.test:sys-loose',
  knowledge: 'hrn:mem:o8600.test:know',
  otherPublic: 'hrn:mem:p8600.test:public',
  personal: 'hrn:mem:o8600.test:personal',
  app: 'hrn:app:o8600.test:app',
  absent: 'hrn:mem:o8600.test:nope',
  // The memory-open gate distinguishes every memory class, a soft-deleted memory, and every other kind: one of each.
  deleted: 'hrn:mem:o8600.test:gone',
  privateOwn: 'hrn:mem:o8600.test:priv-own',
  privateOther: 'hrn:mem:o8600.test:priv-other',
  groupIn: 'hrn:mem:o8600.test:grp-in',
  groupOut: 'hrn:mem:o8600.test:grp-out',
  nodeOpen: 'hrn:node:o8600.test:know:n1',
  nodeConcealed: 'hrn:node:o8600.test:personal:n2',
  agentIn: 'hrn:agent:o8600.test:agent-sys-installed',
  agentOut: 'hrn:agent:p8600.test:agent-p',
  orgIn: 'hrn:org:o8600.test',
  orgOut: 'hrn:org:p8600.test',
  userSelf: 'hrn:user:rd8600',
  userOther: 'hrn:user:ou8600',
  appOut: 'hrn:app:p8600.test:app-p',
};

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { name: 'O', urn: 'o8600.test' } })).id;
  otherOrgId = (await db.organization.create({ data: { name: 'P', urn: 'p8600.test' } })).id;
  const user = async (handle: string, roles: ('READER' | 'ADMIN' | 'OWNER')[] = ['READER']) =>
    (await db.user.create({ data: { id: generateId(), handle, roles } })).id;
  platformAdmin = await user('pa8600', ['ADMIN']);
  reader = await user('rd8600');
  orgAdmin = await user('oa8600');
  outsider = await user('ou8600');
  participant = await user('pt8600');
  await db.orgMember.create({ data: { organizationId: orgId, userId: reader, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: participant, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdmin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: otherOrgId, userId: outsider, role: 'READER' } });
  const sys = async (loc: string) => {
    const m = await db.memory.create({ data: { name: loc, urn: `o8600.test:${loc}`, organizationId: orgId, class: 'system' } });
    return (await db.agent.create({ data: { name: `agent-${loc}`, urn: `o8600.test:agent-${loc}`, organizationId: orgId, systemMemoryId: m.id } })).id;
  };
  const installed = await sys('sys-installed');
  await sys('sys-loose');
  appId = (await db.app.create({ data: { name: 'App', urn: 'o8600.test:app', organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId: installed } });
  await db.appMember.create({ data: { appId, userId: participant, role: 'member' } });
  await db.memory.create({ data: { name: 'know', urn: 'o8600.test:know', organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' } });
  await db.memory.create({ data: { name: 'public', urn: 'p8600.test:public', organizationId: otherOrgId, class: 'knowledge', visibility: 'PUBLIC' } });
  const personal = await db.memory.create({ data: { name: 'personal', urn: 'o8600.test:personal', organizationId: orgId, class: 'personal', userId: outsider } });
  const know = await db.memory.findFirstOrThrow({ where: { urn: 'o8600.test:know' } });
  await db.memory.create({ data: { name: 'gone', urn: 'o8600.test:gone', organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION', deletedAt: new Date() } });
  await db.memory.create({ data: { name: 'priv-own', urn: 'o8600.test:priv-own', organizationId: orgId, class: 'private', userId: reader } });
  await db.memory.create({ data: { name: 'priv-other', urn: 'o8600.test:priv-other', organizationId: orgId, class: 'private', userId: participant } });
  const grpIn = await db.memory.create({ data: { name: 'grp-in', urn: 'o8600.test:grp-in', organizationId: orgId, class: 'group', visibility: 'GROUP' } });
  await db.memoryMember.create({ data: { memoryId: grpIn.id, userId: reader, role: 'reader' } });
  await db.memory.create({ data: { name: 'grp-out', urn: 'o8600.test:grp-out', organizationId: orgId, class: 'group', visibility: 'GROUP' } });
  await createDbNode(db, { loc: 'n1', memoryId: know.id });
  await createDbNode(db, { loc: 'n2', memoryId: personal.id });
  const pSys = await db.memory.create({ data: { name: 'p-sys', urn: 'p8600.test:p-sys', organizationId: otherOrgId, class: 'system' } });
  await db.agent.create({ data: { name: 'agent-p', urn: 'p8600.test:agent-p', organizationId: otherOrgId, visibility: 'ORGANIZATION', systemMemoryId: pSys.id } });
  await db.app.create({ data: { name: 'App P', urn: 'p8600.test:app-p', organizationId: otherOrgId } });
  configIn = (await db.aiServiceConfig.create({ data: { name: 'in', organizationId: orgId, provider: 'anthropic', model: 'm' } })).id;
  configOut = (await db.aiServiceConfig.create({ data: { name: 'out', organizationId: otherOrgId, provider: 'anthropic', model: 'm' } })).id;
  // A worker session credential of `appId` (org O), held by `reader`: a caller presenting it reaches only what its App's
  // owner holds, whoever holds it, and the list must answer as the single form under it.
  const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: installed, name: 'Iris', slug: 'iris' } })).id;
  const session = await db.session.create({ data: { id: generateId(), userId: reader, appId } });
  const raw = `hdr_wsc_${randomBytes(32).toString('hex')}`;
  const credential = await db.workerSessionCredential.create({
    data: {
      sessionId: session.id, workerId, appId, holderUserId: reader, holdAt: null,
      keyHash: createHash('sha256').update(raw).digest('hex'), keyPreview: raw.slice(-4), issuedVia: 'bind', lineageKind: 'token',
    },
  });
  workerCredential = { id: credential.id, sessionId: session.id, workerId } as NonNullable<Context['workerCredential']>;
});

const ALL = () => [R.sysInstalled, R.sysLoose, R.knowledge, R.otherPublic, R.personal, R.app, R.absent];

describe('#8600 effectiveAccesses: each entry is the single answer (same-answer matrix)', () => {
  it('platform admin, self-audit: every resource, unknown and unopenable included', async () => {
    const got = await expectSameAnswer(platformAdmin, ALL(), ctx({ userId: platformAdmin, roles: ['ADMIN'] }));
    expect('ok' in got && (got.ok as unknown[]).filter((e) => e === null).length).toBeGreaterThan(0);
  });

  it('org member, self-audit: the readable ones answered, the unopenable and the absent null', async () => {
    const got = await expectSameAnswer(reader, ALL(), ctx({ userId: reader, roles: ['READER'] }));
    // The reader opens neither system memory nor another person's personal memory: null, as for the absent one.
    expect(got).toMatchObject({ ok: [null, null, { canRead: true }, { canRead: true }, null, { canRead: false }, null] });
  });

  it('App participant, self-audit: the installed Agent\'s system memory is read, the loose one is null', async () => {
    const got = await expectSameAnswer(participant, [R.sysInstalled, R.sysLoose], ctx({ userId: participant, roles: ['READER'] }));
    expect(got).toMatchObject({ ok: [{ canRead: true }, null] });
  });

  it('App key (no user): unopenable and absent entries are null; an openable one is the caller gate\'s FORBIDDEN', async () => {
    const key = ctx({ appId, roles: [] });
    expect(await expectSameAnswer(reader, [R.personal, R.absent], key)).toEqual({ ok: [null, null] });
    // R.otherPublic is openable by anyone, so the key reaches the caller gate, which refuses a caller with no user.
    expect(await single(reader, R.otherPublic, key)).toEqual({ err: FORBIDDEN });
    expect(await expectSameAnswer(reader, [R.personal, R.otherPublic, R.absent], key)).toEqual({ err: FORBIDDEN });
  });

  it('a memory the caller cannot read and an unknown resource answer the identical null', async () => {
    const c = ctx({ userId: reader, roles: ['READER'] });
    expect(await single(reader, R.personal, c)).toEqual(await single(reader, R.absent, c));
    expect(await list(reader, [R.personal], c)).toEqual({ ok: [null] });
    expect(await list(reader, [R.absent], c)).toEqual({ ok: [null] });
  });

  it('cross-subject, privileged (org ADMIN on its own org\'s resources): every entry is the single answer', async () => {
    await expectSameAnswer(reader, [R.knowledge, R.sysInstalled, R.app, R.absent], ctx({ userId: orgAdmin, roles: ['READER'] }));
  });

  it('cross-subject, not privileged: FORBIDDEN for the whole call', async () => {
    const got = await expectSameAnswer(participant, [R.knowledge, R.absent], ctx({ userId: reader, roles: ['READER'] }));
    expect(got).toEqual({ err: FORBIDDEN });
  });

  it('cross-subject, privileged for some resources and not others: one FORBIDDEN that does not say which', async () => {
    const c = ctx({ userId: orgAdmin, roles: ['READER'] });
    // The org ADMIN may audit org O's knowledge memory, not org P's PUBLIC one (which it can open).
    const mixed = await expectSameAnswer(reader, [R.knowledge, R.otherPublic], c);
    const reversed = await list(reader, [R.otherPublic, R.knowledge], c);
    const onlyForbidden = await list(reader, [R.otherPublic], c);
    expect(mixed).toEqual({ err: FORBIDDEN });
    expect(reversed).toEqual(mixed);
    expect(onlyForbidden).toEqual(mixed);
  });

  it('an impersonated session: in-scope entries are the single answers; an out-of-scope resource is FORBIDDEN for the call', async () => {
    const imp = impersonating(reader);
    await expectSameAnswer(reader, [R.knowledge, R.app, R.absent], imp);
    const out = await expectSameAnswer(reader, [R.knowledge, R.otherPublic], imp);
    expect(out).toEqual({ err: FORBIDDEN });
  });

  it('an impersonated session judges the subject within the session\'s org: a platform admin subject holds no platform role on its system memories', async () => {
    const sources = (o: Outcome) => ('ok' in o ? (o.ok as ({ grants: { source: string }[] } | null)[]).map((e) => e?.grants.map((g) => g.source) ?? null) : o);
    // Outside an impersonation the platform role is a grant on an organization's Agent's system memory (with no capability).
    const plain = await expectSameAnswer(platformAdmin, [R.sysLoose, R.sysInstalled], ctx({ userId: orgAdmin, roles: ['READER'] }));
    expect(sources(plain)).toEqual([['PLATFORM_ROLE'], ['PLATFORM_ROLE']]);
    // An impersonated session carries no platform role, for the subject it audits either: both forms answer no grant.
    const imp = impersonating(orgAdmin);
    const scoped = await expectSameAnswer(platformAdmin, [R.sysLoose, R.sysInstalled], imp);
    expect(sources(scoped)).toEqual([[], []]);
    // The single form, on its own.
    expect(await single(platformAdmin, R.sysLoose, imp)).toMatchObject({ ok: { grants: [], canRead: false } });
  });

  it('a duplicate resource is answered at each of its places, and the order asked is kept', async () => {
    const c = ctx({ userId: platformAdmin, roles: ['ADMIN'] });
    const refs = [R.knowledge, R.app, R.absent, R.knowledge, R.sysInstalled];
    const got = await expectSameAnswer(platformAdmin, refs, c);
    const back = await list(platformAdmin, [...refs].reverse(), c);
    expect(back).toEqual({ ok: [...(got as { ok: unknown[] }).ok].reverse() });
  });

  it('the subject given as a hrn:user: URN answers as by id; a memory\'s bare id is null, as in the single form', async () => {
    const c = ctx({ userId: reader, roles: ['READER'] });
    const knowId = (await db.memory.findFirstOrThrow({ where: { urn: 'o8600.test:know' } })).id;
    const byUrn = await expectSameAnswer('hrn:user:rd8600', [R.knowledge, knowId, R.personal, R.absent], c);
    // A bare id resolves only an AI service configuration (the one URN-less kind), so a memory's id is the absent answer.
    expect(byUrn).toMatchObject({ ok: [{ canRead: true, user: { id: reader } }, null, null, null] });
    expect(await list(reader, [R.knowledge, knowId, R.personal, R.absent], c)).toEqual(byUrn);
  });

  it('an empty list answers an empty list', async () => {
    expect(await list(reader, [], ctx({ userId: reader, roles: ['READER'] }))).toEqual({ ok: [] });
  });
});

/** Every kind and memory class the open gate distinguishes, the soft-deleted and the absent included. */
const WIDE = () => [
  R.knowledge, R.deleted, R.privateOwn, R.privateOther, R.groupIn, R.groupOut, R.personal, R.otherPublic, R.sysInstalled,
  R.sysLoose, R.nodeOpen, R.nodeConcealed, R.agentIn, R.agentOut, R.orgIn, R.orgOut, R.userSelf, R.userOther, R.app,
  R.appOut, configIn, configOut, R.absent,
];

describe('#8600 effectiveAccesses: the memory-open gate over every class and kind', () => {
  it('self-audit by an org member: each entry is the single answer, the concealed and the soft-deleted null as the absent', async () => {
    const c = ctx({ userId: reader, roles: ['READER'] });
    const refs = WIDE();
    const got = await expectSameAnswer(reader, refs, c);
    const at = (ref: string) => (got as { ok: unknown[] }).ok[refs.indexOf(ref)];
    for (const ref of [R.deleted, R.privateOther, R.groupOut, R.personal, R.sysLoose, R.nodeConcealed, R.absent]) expect(at(ref), ref).toBeNull();
    for (const ref of [R.knowledge, R.privateOwn, R.groupIn, R.nodeOpen]) expect(at(ref), ref).toMatchObject({ canRead: true });
  });

  it('self-audit by an outsider: the other org\'s memories, nodes and Agents are null, never FORBIDDEN', async () => {
    const c = ctx({ userId: outsider, roles: ['READER'] });
    const refs = [R.knowledge, R.deleted, R.privateOwn, R.groupIn, R.nodeOpen, R.agentIn, R.sysInstalled, R.absent];
    expect(await expectSameAnswer(outsider, refs, c)).toEqual({ ok: refs.map(() => null) });
  });

  it('cross-subject by the org ADMIN on its own org\'s resources: each entry is the single answer', async () => {
    const c = ctx({ userId: orgAdmin, roles: ['READER'] });
    await expectSameAnswer(reader, [R.knowledge, R.deleted, R.groupIn, R.groupOut, R.nodeOpen, R.agentIn, R.orgIn, R.app, configIn, R.absent], c);
  });

  it('cross-subject by a non-admin: a concealed memory, node or Agent is null; any openable resource fails the call FORBIDDEN', async () => {
    const c = ctx({ userId: outsider, roles: ['READER'] });
    expect(await expectSameAnswer(reader, [R.knowledge, R.nodeOpen, R.agentIn, R.privateOwn, R.absent], c)).toEqual({ ok: [null, null, null, null, null] });
    expect(await expectSameAnswer(reader, [R.knowledge, R.orgOut, R.absent], c)).toEqual({ err: FORBIDDEN });
  });

  it('platform admin over every kind: each entry is the single answer', async () => {
    await expectSameAnswer(reader, WIDE(), ctx({ userId: platformAdmin, roles: ['ADMIN'] }));
  });
});

describe('#8600 effectiveAccesses under a worker session credential', () => {
  it('self-audit: what the credential\'s App owner holds is answered, the rest null or FORBIDDEN exactly as the single form', async () => {
    const c = ctx({ userId: reader, roles: ['READER'], workerCredential });
    const inside = [R.knowledge, R.groupIn, R.nodeOpen, R.sysInstalled, R.app, R.agentIn, R.orgIn, configIn, R.absent];
    const got = await expectSameAnswer(reader, inside, c);
    // The installed Agent's system memory and the org's configuration are not the reader's to open, credential or not.
    expect(got).toMatchObject({ ok: [{ canRead: true }, { canRead: true }, { canRead: true }, null, { canRead: false }, { canRead: false }, { canRead: true }, null, null] });
    // The holder's own private memory is outside every credential's reach (#1880 S4): null, as the absent one.
    const own = await expectSameAnswer(reader, [R.privateOwn, R.absent], c);
    expect(own).toEqual({ ok: [null, null] });
    // Without the credential the same caller opens it: the null is the credential's, not the caller's.
    expect(await list(reader, [R.privateOwn], ctx({ userId: reader, roles: ['READER'] }))).toMatchObject({ ok: [{ canRead: true }] });
  });

  it('self-audit mixing resources inside and outside its App\'s owner: the same answer as the single form, entry by entry', async () => {
    const c = ctx({ userId: reader, roles: ['READER'], workerCredential });
    await expectSameAnswer(reader, [R.knowledge, R.appOut], c);
    await expectSameAnswer(reader, [R.knowledge, R.otherPublic, R.agentOut, R.absent], c);
    await expectSameAnswer(reader, [R.knowledge, R.orgOut], c);
    await expectSameAnswer(reader, [R.knowledge, configOut], c);
    await expectSameAnswer(reader, WIDE(), c);
  });

  it('cross-subject, the holder an org ADMIN: inside its App\'s owner the single answers; one resource outside fails the call FORBIDDEN', async () => {
    const c = ctx({ userId: orgAdmin, roles: ['READER'], workerCredential });
    await expectSameAnswer(reader, [R.knowledge, R.app, R.orgIn, configIn, R.absent], c);
    const out = await expectSameAnswer(reader, [R.knowledge, R.appOut], c);
    expect(out).toEqual({ err: FORBIDDEN });
  });

  it('a platform admin holding the credential gets no platform reach through it', async () => {
    const c = ctx({ userId: platformAdmin, roles: ['ADMIN'], workerCredential });
    // Without the credential the platform admin audits org P's App; with it, that one resource fails the whole call.
    expect(await list(reader, [R.knowledge, R.appOut], ctx({ userId: platformAdmin, roles: ['ADMIN'] }))).toMatchObject({ ok: [{ canRead: true }, { canRead: false }] });
    expect(await expectSameAnswer(reader, [R.knowledge, R.appOut], c)).toEqual({ err: FORBIDDEN });
    expect(await expectSameAnswer(reader, [R.appOut, R.knowledge], c)).toEqual({ err: FORBIDDEN });
    // Outside its App's owner the credential opens nothing, so a self-audit answers null where the admin alone opens it.
    const outside = [R.appOut, R.agentOut, R.orgOut, configOut, R.userOther];
    expect(await expectSameAnswer(platformAdmin, outside, c)).toMatchObject({ ok: [null, null, null, null, { canRead: true }] });
    expect(await list(platformAdmin, outside, ctx({ userId: platformAdmin, roles: ['ADMIN'] }))).toMatchObject({ ok: [{}, {}, {}, {}, {}] });
    // A concealed kind outside its reach is null on a cross-subject audit too, never the caller gate's FORBIDDEN.
    expect(await expectSameAnswer(reader, [R.knowledge, R.agentOut, R.sysLoose, R.personal, R.otherPublic, R.absent], c))
      .toMatchObject({ ok: [{ canRead: true }, null, { canRead: false }, null, { canRead: true }, null] });
    await expectSameAnswer(reader, [R.knowledge, R.app, R.orgIn, R.absent], c);
  });
});

describe('#8600 effectiveAccesses: the whole-call refusals', () => {
  it('an unknown subject is one NOT_FOUND (subject: user), as the single form answers it', async () => {
    const c = ctx({ userId: platformAdmin, roles: ['ADMIN'] });
    const missing = generateId();
    const s = await single(missing, R.knowledge, c);
    expect(s).toEqual({ err: { message: 'User not found', extensions: { code: 'NOT_FOUND', subject: 'user' } } });
    expect(await list(missing, [R.knowledge, R.absent, R.app], c)).toEqual(s);
  });

  it('a malformed resource URN is that entry\'s null, as the absent one; a malformed subject URN fails the call as the single form', async () => {
    const c = ctx({ userId: reader, roles: ['READER'] });
    expect(await single(reader, 'hrn:mem:', c)).toEqual({ err: NOT_FOUND_RESOURCE });
    expect(await expectSameAnswer(reader, [R.knowledge, 'hrn:mem:', R.absent], c)).toMatchObject({ ok: [{ canRead: true }, null, null] });
    // The subject's malformed URN is the same UrnNotQualifiedError for both (the wire maps it to URN_NOT_QUALIFIED, #374).
    const bad = await Q.effectiveAccess(null, { user: 'hrn:user:', resource: R.knowledge }, c).catch((e: Error) => e);
    expect(bad).toBeInstanceOf(UrnNotQualifiedError);
    const badList = await Q.effectiveAccesses(null, { user: 'hrn:user:', resources: [R.knowledge, R.absent] }, c).catch((e: Error) => e);
    expect(badList).toBeInstanceOf(UrnNotQualifiedError);
    expect((badList as Error).message).toBe((bad as Error).message);
  });

  it('more than 200 resources is BAD_USER_INPUT before any work: only its one rate unit is spent, no resource is read', async () => {
    // The one unit a refused call spends (#8699, cor:api:260:02) is the rate admission's own transaction, and inside it no
    // table but the rate tables (a model delegate is a lower-case name; Prisma's own members are `$` or `_`); any other use
    // of the database before the cap would read a subject or a resource.
    const rateOnly = (k: string | symbol) => typeof k !== 'string' || !/^[a-z]/.test(k) || k.startsWith('rateLimit');
    const onlyRate = new Proxy(db, {
      get: (t, k) => {
        if (k !== '$transaction') throw new Error(`the database was touched before the cap: ${String(k)}`);
        return (fn: (tx: unknown) => unknown, ...rest: unknown[]) =>
          (t.$transaction as (...x: unknown[]) => unknown)(
            (tx: object) => fn(new Proxy(tx, {
              get: (x, key, r) => {
                if (!rateOnly(key)) throw new Error(`the rate transaction touched ${String(key)} before the cap`);
                return Reflect.get(x, key, r);
              },
            })),
            ...rest,
          );
      },
    });
    const c = ctx({ userId: platformAdmin, roles: ['ADMIN'], db: onlyRate as Context['db'] });
    const refs = Array.from({ length: EFFECTIVE_ACCESSES_MAX + 1 }, (_, i) => `hrn:mem:o8600.test:n${i}`);
    const got = await list(generateId(), refs, c);
    expect(got).toMatchObject({ err: { extensions: { code: 'BAD_USER_INPUT' } } });
  });

  it('200 resources is served, one entry each', async () => {
    const refs = Array.from({ length: EFFECTIVE_ACCESSES_MAX }, (_, i) => (i === 7 ? R.knowledge : `hrn:mem:o8600.test:n${i}`));
    const got = await list(reader, refs, ctx({ userId: reader, roles: ['READER'] }));
    expect('ok' in got && (got.ok as unknown[]).length).toBe(EFFECTIVE_ACCESSES_MAX);
    expect((got as { ok: unknown[] }).ok[7]).toMatchObject({ canRead: true });
  });
});

describe('#8600 effectiveAccesses over GraphQL', () => {
  it('a null entry carries no error: the response has data and no errors', async () => {
    const server = new ApolloServer({ typeDefs, resolvers });
    const res = await server.executeOperation(
      { query: 'query($u: ID!, $r: [ID!]!) { effectiveAccesses(user: $u, resources: $r) { canRead user { id } } }', variables: { u: reader, r: [R.personal, R.knowledge, R.absent] } },
      { contextValue: ctx({ userId: reader, roles: ['READER'] }) });
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(res.body.singleResult.errors).toBeUndefined();
    expect(res.body.singleResult.data).toEqual({ effectiveAccesses: [null, { canRead: true, user: { id: reader } }, null] });
  });
});

/** The installed Agent's system memory, resolved as the list resolver does; no other kind of ref is asked for here. */
function resolveSysInstalled() {
  return resolveResource(db, R.sysInstalled, {
    parseType: () => 'memory',
    resolveMemoryRef: async () => ({ id: (await db.memory.findFirstOrThrow({ where: { urn: 'o8600.test:sys-installed' } })).id }),
    resolveNodeRef: async () => { throw new Error('unused'); }, resolveAppRef: async () => { throw new Error('unused'); },
    resolveAgentRef: async () => { throw new Error('unused'); }, resolveOrgRef: async () => { throw new Error('unused'); },
    resolveUserRef: async () => { throw new Error('unused'); },
  });
}

describe('#8600 the per-call memo serves only the subject and scope it was built for', () => {
  it('computeEffectiveAccess refuses a memo built for another subject, or for another impersonation scope', async () => {
    const resolved = await resolveSysInstalled();
    const subject: Subject = { id: participant, roles: ['READER'] };
    const other: Subject = { id: reader, roles: ['READER'] };
    await expect(computeEffectiveAccess(db, subject, resolved!, { memo: createEffectiveAccessMemo(other) })).rejects.toThrow(/different subject or scope/);
    await expect(computeEffectiveAccess(db, subject, resolved!, { memo: createEffectiveAccessMemo(subject, { restrictOrgId: orgId }) })).rejects.toThrow(/different subject or scope/);
    const memo = createEffectiveAccessMemo(subject);
    expect(await computeEffectiveAccess(db, subject, resolved!, { memo })).toEqual(await computeEffectiveAccess(db, subject, resolved!));
  });

  it('a subject rebuilt with the same id and the same roles is the same subject; another role set is not', async () => {
    const resolved = await resolveSysInstalled();
    const memo = createEffectiveAccessMemo({ id: participant, roles: ['READER', 'CONTRIBUTOR'] });
    const plain = await computeEffectiveAccess(db, { id: participant, roles: ['READER', 'CONTRIBUTOR'] }, resolved!);
    // An equal Subject built afresh, its roles in another order: served by the memo, with the plain answer.
    expect(await computeEffectiveAccess(db, { id: participant, roles: ['CONTRIBUTOR', 'READER'] }, resolved!, { memo })).toEqual(plain);
    // The same id with a role more, a role fewer, or one role repeated in place of another: refused.
    for (const roles of [['READER', 'CONTRIBUTOR', 'ADMIN'], ['READER'], ['READER', 'READER']] as Subject['roles'][]) {
      await expect(computeEffectiveAccess(db, { id: participant, roles }, resolved!, { memo })).rejects.toThrow(/different subject or scope/);
    }
  });
});

// #8709: the subject's memberships are read once for one call and dropped with it.
describe('#8709 the subject\'s memberships within one call, and no longer', () => {
  const asAdmin = () => ctx({ userId: platformAdmin, roles: ['ADMIN'] });
  type Audit = { grants: { source: string; role: string }[] };
  const orgRoles = (o: Outcome) => (o as { ok: Audit[] }).ok.map((a) => a.grants.filter((g) => g.source === 'ORG_ROLE').map((g) => g.role));

  it('each memory is judged by the subject\'s role in its own organization', async () => {
    await db.orgMember.create({ data: { organizationId: otherOrgId, userId: reader, role: 'ADMIN' } });
    const got = await expectSameAnswer(reader, [R.knowledge, R.otherPublic, R.orgIn, R.orgOut], asAdmin());
    expect(orgRoles(got)).toEqual([['READER'], ['ADMIN'], ['READER'], ['ADMIN']]);
  });

  it('a membership revoked between two calls grants nothing on the second, in either form', async () => {
    const refs = [R.knowledge, R.agentIn, R.orgIn];
    const before = await list(reader, refs, asAdmin());
    expect(orgRoles(before)[0]).toEqual(['READER']);
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: reader }, data: { deletedAt: new Date() } });
    const after = await expectSameAnswer(reader, refs, asAdmin());
    expect(orgRoles(after)).toEqual([[], [], []]);
  });
});
