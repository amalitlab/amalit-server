/**
 * amalit-server#9979 group 1 (follow-ups of #9738, Suspend on this server): what the SERVED doors do with the real sender wiring, and
 * what the schema says of them.
 *
 * suspendUserHere9738.test.ts drives the doors through `createEndUserAccessMutations(stub)`, so a door wired to the wrong sender, or a
 * sender that ignores the record's act, passes it. Here the mail provider is the one mock (`resend`), the doors are the ones the served
 * schema uses (`resolvers.Mutation`, with `endUserAccessMutations`' own post-commit delivery), the calls are GraphQL documents executed
 * against the served SDL, and the mail that reaches the provider must be the text of the act, to the person, with no reason in it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql, isNonNullType, isObjectType, printType } from 'graphql';

const send = vi.fn();
vi.mock('resend', () => ({ Resend: class { emails = { send }; } }));

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
const { typeDefs } = await import('../api/graphql/schema/typeDefs.js');
const { portalPersonCtx } = await import('../../modules/auth/test/portalPerson.js');
const { sendAccessEndNotice } = await import('../../modules/auth/auth/email.js');

const schema = buildSchema(typeDefs as unknown as string);
const fieldResolver = (p: unknown, a: unknown, c: unknown, i: { parentType: { name: string }; fieldName: string }) => {
  const fn = (resolvers as unknown as Record<string, Record<string, (...x: unknown[]) => unknown>>)[i.parentType.name]?.[i.fieldName];
  return typeof fn === 'function' ? fn(p, a, c, i) : defaultFieldResolver(p, a as never, c, i as never);
};
const run = (source: string, contextValue: unknown, variableValues?: Record<string, unknown>) =>
  graphql({ schema, source, contextValue, variableValues, fieldResolver: fieldResolver as never });

const SUSPEND = 'mutation($u: ID!, $r: String!) { suspendUserHere(userRef: $u, reason: $r) { recordId userId suspendedAt changed } }';
const LIFT = 'mutation($u: ID!, $r: String!) { liftUserSuspensionHere(userRef: $u, reason: $r) { recordId userId suspendedAt changed } }';
const END = 'mutation($u: ID!, $r: String!) { endUserAccess(userRef: $u, reason: $r) { recordId accessEpoch } }';

let sue: { id: string; email: string };
let admin: { id: string };

beforeEach(async () => {
  process.env.RESEND_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'noreply@example.test';
  send.mockReset();
  send.mockResolvedValue({ data: { id: 'mail-1' }, error: null });
  await cleanDb(db);
  const tag = generateId().slice(-8).toLowerCase();
  const s = await db.user.create({ data: { id: generateId(), handle: `sue-${tag}`, email: `sue-${tag}@example.test`, roles: ['READER'] } });
  sue = { id: s.id, email: s.email! };
  admin = await db.user.create({ data: { id: generateId(), handle: `adm-${tag}`, email: `adm-${tag}@example.test`, roles: ['ADMIN'] } });
  await db.user.create({ data: { id: generateId(), handle: `adm2-${tag}`, email: `adm2-${tag}@example.test`, roles: ['ADMIN'] } }); // not the last one
});

/** The messages the provider has been handed, as `{ to, subject, html }`. */
const mails = () => send.mock.calls.map(([m]) => m as { to: string; subject: string; html: string });
const REASON = 'reason-words-9979-not-in-mail';

describe('#9979: the served doors deliver the notice of their own act, through the real sender', () => {
  it('suspendUserHere, then liftUserSuspensionHere, then endUserAccess: each mails the person the text of its act, with no reason', async () => {
    const ctx = await portalPersonCtx(db, admin.id);
    const s = await run(SUSPEND, ctx, { u: sue.id, r: REASON });
    expect(s.errors).toBeUndefined();
    expect(s.data!.suspendUserHere).toMatchObject({ userId: sue.id, changed: true });
    await vi.waitFor(() => expect(mails().map((m) => m.subject)).toEqual([expect.stringMatching(/account is suspended$/)]));

    const l = await run(LIFT, ctx, { u: sue.id, r: REASON });
    expect(l.errors).toBeUndefined();
    expect(l.data!.liftUserSuspensionHere).toMatchObject({ userId: sue.id, suspendedAt: null, changed: true });
    await vi.waitFor(() => expect(mails()).toHaveLength(2));
    expect(mails()[1]!.subject).toMatch(/no longer suspended$/);

    const e = await run(END, ctx, { u: sue.id, r: REASON });
    expect(e.errors).toBeUndefined();
    await vi.waitFor(() => expect(mails()).toHaveLength(3));
    const { accessEndNoticeContent } = await import('../../modules/auth/auth/email.js');
    expect(mails()[2]!.subject).toBe(accessEndNoticeContent().subject);

    // Each to the person, each with its own text, none naming the reason the administrator gave.
    expect(mails().map((m) => m.to)).toEqual([sue.email, sue.email, sue.email]);
    expect(new Set(mails().map((m) => m.subject)).size).toBe(3);
    expect(JSON.stringify(mails())).not.toContain(REASON);
  });

  it('a repeat of the suspension changes nothing and mails nothing', async () => {
    const ctx = await portalPersonCtx(db, admin.id);
    await run(SUSPEND, ctx, { u: sue.id, r: REASON });
    await vi.waitFor(() => expect(mails()).toHaveLength(1));
    const again = await run(SUSPEND, ctx, { u: sue.id, r: REASON });
    expect(again.data!.suspendUserHere).toMatchObject({ changed: false });
    await new Promise((r) => setTimeout(r, 400));
    expect(mails()).toHaveLength(1);
  });
});

describe('#9979: sendAccessEndNotice judges the record\'s act', () => {
  it('suspend and lift send their own text, End access its own; no act and an unknown act send nothing', async () => {
    await sendAccessEndNotice('a@example.test', 'suspend');
    await sendAccessEndNotice('a@example.test', 'lift');
    await sendAccessEndNotice('a@example.test', 'end-access');
    const subjects = mails().map((m) => m.subject);
    expect(new Set(subjects).size).toBe(3);
    expect(subjects[0]).toMatch(/is suspended$/);
    expect(subjects[1]).toMatch(/no longer suspended$/);
    send.mockClear();
    await expect(sendAccessEndNotice('a@example.test')).rejects.toThrow(/no notice text for the access act/);
    await expect(sendAccessEndNotice('a@example.test', 'freeze')).rejects.toThrow(/no notice text for the access act/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('#9979: the schema says what the two mutations take and answer (SDL level)', () => {
  const mutation = () => schema.getMutationType()!.getFields();
  it('both take (userRef: ID!, reason: String!) and answer UserSuspensionResult!, whose fields are the record, the person, the time and the change', () => {
    for (const name of ['suspendUserHere', 'liftUserSuspensionHere']) {
      const f = mutation()[name]!;
      expect(f, name).toBeDefined();
      expect(f.args.map((a) => `${a.name}: ${a.type}`)).toEqual(['userRef: ID!', 'reason: String!']);
      expect(String(f.type)).toBe('UserSuspensionResult!');
      expect(f.description ?? '', `${name} says what it does`).toMatch(/last|lift|suspend/i);
    }
    const t = schema.getType('UserSuspensionResult');
    expect(isObjectType(t)).toBe(true);
    const fields = Object.fromEntries(Object.entries((t as import('graphql').GraphQLObjectType).getFields()).map(([k, v]) => [k, String(v.type)]));
    expect(fields).toEqual({ recordId: 'ID!', userId: 'ID!', suspendedAt: 'DateTime', changed: 'Boolean!' });
    expect(isNonNullType(mutation()['suspendUserHere']!.type)).toBe(true);
    expect(printType(t!)).toContain('suspendedAt: DateTime');
  });

  it('a document that leaves the reason out, or passes it as a number, fails validation before any resolver runs', async () => {
    const ctx = await portalPersonCtx(db, admin.id);
    for (const source of [
      `mutation { suspendUserHere(userRef: "${sue.id}") { changed } }`,
      `mutation { liftUserSuspensionHere(userRef: "${sue.id}", reason: 7) { changed } }`,
      `mutation { suspendUserHere(reason: "x") { changed } }`,
    ]) {
      const r = await run(source, ctx);
      expect(r.data ?? null).toBeNull();
      expect(r.errors?.[0]?.extensions?.code ?? 'GRAPHQL_VALIDATION_FAILED', source).toBe('GRAPHQL_VALIDATION_FAILED');
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: sue.id } })).localSuspendedAt).toBeNull();
  });

  it('a caller with no sign-in is refused by the served mutation (UNAUTHENTICATED), and the person is untouched', async () => {
    const r = await run(SUSPEND, { db }, { u: sue.id, r: REASON });
    expect(r.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');
    expect((await db.user.findUniqueOrThrow({ where: { id: sue.id } })).localSuspendedAt).toBeNull();
    expect(mails()).toHaveLength(0);
  });
});
