/**
 * #8600: `effectiveAccesses(user, resources)`, the list form of `effectiveAccess`. Each entry must be the single form's
 * answer for that resource (the same-answer matrix, Petra's acceptance plus Vera's FIT additions), with the single form's
 * refusals placed as QAEB = A (Holger, 2026-12-25) says:
 *  - absent and unopenable: that entry is null, the same null for both;
 *  - a refusal about the caller (impersonation scope, caller gate): the whole call fails FORBIDDEN, one error whichever
 *    resource caused it;
 *  - an unknown subject: the whole call fails NOT_FOUND (subject: user);
 *  - over 200 resources: BAD_USER_INPUT before any work.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { computeEffectiveAccess, createEffectiveAccessMemo, resolveResource, type Subject } from '../../../lib/auth/effectiveAccess.js';

const Q = resolvers.Query as unknown as {
  effectiveAccess: (p: unknown, a: { user: string; resource: string }, c: Context) => Promise<unknown>;
  effectiveAccesses: (p: unknown, a: { user: string; resources: string[] }, c: Context) => Promise<unknown[]>;
};
const ctx = (over: Partial<Context>): Context => ({ db, workerCredential: null, ...over }) as Context;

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
const R = {
  sysInstalled: 'hrn:mem:o8600.test:sys-installed',
  sysLoose: 'hrn:mem:o8600.test:sys-loose',
  knowledge: 'hrn:mem:o8600.test:know',
  otherPublic: 'hrn:mem:p8600.test:public',
  personal: 'hrn:mem:o8600.test:personal',
  app: 'hrn:app:o8600.test:app',
  absent: 'hrn:mem:o8600.test:nope',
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
  await db.memory.create({ data: { name: 'personal', urn: 'o8600.test:personal', organizationId: orgId, class: 'personal', userId: outsider } });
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
    expect(got).toMatchObject({ ok: [null, null, { canRead: true }, expect.anything(), null, expect.anything(), null] });
  });

  it('App participant, self-audit: the installed Agent\'s system memory is read, the loose one is null', async () => {
    const got = await expectSameAnswer(participant, [R.sysInstalled, R.sysLoose], ctx({ userId: participant, roles: ['READER'] }));
    expect(got).toMatchObject({ ok: [{ canRead: true }, null] });
  });

  it('App key (no user): unopenable and absent entries are null; an openable one is the caller gate\'s FORBIDDEN', async () => {
    const key = ctx({ appId, roles: [] });
    await expectSameAnswer(reader, [R.personal, R.absent], key);
    await expectSameAnswer(reader, [R.personal, R.otherPublic, R.absent], key);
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
    const imp = ctx({ userId: reader, roles: [], impersonation: { orgId } as Context['impersonation'] });
    await expectSameAnswer(reader, [R.knowledge, R.app, R.absent], imp);
    const out = await expectSameAnswer(reader, [R.knowledge, R.otherPublic], imp);
    expect(out).toEqual({ err: FORBIDDEN });
  });

  it('a duplicate resource is answered at each of its places, and the order asked is kept', async () => {
    const c = ctx({ userId: platformAdmin, roles: ['ADMIN'] });
    const refs = [R.knowledge, R.app, R.absent, R.knowledge, R.sysInstalled];
    const got = await expectSameAnswer(platformAdmin, refs, c);
    const back = await list(platformAdmin, [...refs].reverse(), c);
    expect(back).toEqual({ ok: [...(got as { ok: unknown[] }).ok].reverse() });
  });

  it('an empty list answers an empty list', async () => {
    expect(await list(reader, [], ctx({ userId: reader, roles: ['READER'] }))).toEqual({ ok: [] });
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

  it('more than 200 resources is BAD_USER_INPUT before any work (the database is never touched)', async () => {
    const untouchable = new Proxy({}, { get: () => { throw new Error('the database was touched before the cap'); } });
    const c = ctx({ userId: platformAdmin, roles: ['ADMIN'], db: untouchable as Context['db'] });
    const refs = Array.from({ length: 201 }, (_, i) => `hrn:mem:o8600.test:n${i}`);
    const got = await list(generateId(), refs, c);
    expect(got).toMatchObject({ err: { extensions: { code: 'BAD_USER_INPUT' } } });
  });

  it('200 resources is served, one entry each', async () => {
    const refs = Array.from({ length: 200 }, (_, i) => (i === 7 ? R.knowledge : `hrn:mem:o8600.test:n${i}`));
    const got = await list(reader, refs, ctx({ userId: reader, roles: ['READER'] }));
    expect('ok' in got && (got.ok as unknown[]).length).toBe(200);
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

describe('#8600 the per-call memo serves only the subject and scope it was built for', () => {
  it('computeEffectiveAccess refuses a memo built for another subject, or for another impersonation scope', async () => {
    const resolved = await resolveResource(db, R.sysInstalled, {
      parseType: () => 'memory',
      resolveMemoryRef: async () => ({ id: (await db.memory.findFirstOrThrow({ where: { urn: 'o8600.test:sys-installed' } })).id }),
      resolveNodeRef: async () => { throw new Error('unused'); }, resolveAppRef: async () => { throw new Error('unused'); },
      resolveAgentRef: async () => { throw new Error('unused'); }, resolveOrgRef: async () => { throw new Error('unused'); },
      resolveUserRef: async () => { throw new Error('unused'); },
    });
    const subject: Subject = { id: participant, roles: ['READER'] };
    const other: Subject = { id: reader, roles: ['READER'] };
    await expect(computeEffectiveAccess(db, subject, resolved!, undefined, createEffectiveAccessMemo(other))).rejects.toThrow(/different subject or scope/);
    await expect(computeEffectiveAccess(db, subject, resolved!, undefined, createEffectiveAccessMemo(subject, { restrictOrgId: orgId }))).rejects.toThrow(/different subject or scope/);
    const memo = createEffectiveAccessMemo(subject);
    expect(await computeEffectiveAccess(db, subject, resolved!, undefined, memo)).toEqual(await computeEffectiveAccess(db, subject, resolved!));
  });
});
