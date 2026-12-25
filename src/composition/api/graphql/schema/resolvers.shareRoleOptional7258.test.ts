/**
 * #7258 (hrn:node:hadronmemory.com:specs:cor:dmo:060:08): `role` is optional on `updateMemoryShareRole`. Left out, the stored role
 * is kept, as a left-out `endsAt` keeps the end time, so a client that only sets, renews or clears an end time cannot overwrite a
 * role another write changed in between. A call with neither `role` nor `endsAt` is refused BAD_USER_INPUT and nothing is written
 * (`endsAt: null` counts as given: it clears). Authorization and the not-found answer do not depend on `role`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql, validateSchema } from 'graphql';
import { typeDefs } from './typeDefs.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from './resolvers.js';

const M = resolvers.Mutation as any;

let ada: { id: string };
let ben: { id: string };
let cat: { id: string };
let P: { id: string };

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });
const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
const row = () => db.memoryShare.findUniqueOrThrow({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } } });
const update = (args: Record<string, unknown>, who = ada.id) =>
  M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: ben.id, ...args }, ctx(who));

beforeEach(async () => {
  await cleanDb(db);
  ada = await db.user.create({ data: { id: generateId(), githubId: 725801, githubUsername: 'ada7258', handle: 'ada7258' } });
  ben = await db.user.create({ data: { id: generateId(), githubId: 725802, githubUsername: 'ben7258', handle: 'ben7258' } });
  cat = await db.user.create({ data: { id: generateId(), githubId: 725803, githubUsername: 'cat7258', handle: 'cat7258' } });
  P = await db.memory.create({
    data: { id: generateId(), urn: `p7258-${generateId().slice(-8)}`, name: 'p7258', class: 'personal', userId: ada.id, ownerUserId: ada.id },
    select: { id: true },
  });
  await db.memoryShare.create({ data: { memoryId: P.id, granteeId: ben.id, grantorId: ada.id, role: 'reader', endsAt: null } });
});

describe('#7258 through the executable schema, as a client sends it', () => {
  const schema = buildSchema(typeDefs);
  const run = (source: string, variableValues: Record<string, unknown>, userId: string): Promise<any> => graphql({
    schema, source, variableValues, contextValue: ctx(userId),
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const resolver = fields?.[info.fieldName];
      return typeof resolver === 'function' ? resolver(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
  const END_ONLY = 'mutation($m: ID!, $g: ID!, $e: DateTime) { updateMemoryShareRole(memoryRef: $m, granteeRef: $g, endsAt: $e) { memoryShare { role endsAt } } }';
  const NEITHER = 'mutation($m: ID!, $g: ID!) { updateMemoryShareRole(memoryRef: $m, granteeRef: $g) { memoryShare { role } } }';

  it('a query with no role validates and sets the end time, keeping a role changed after the caller read it', async () => {
    await db.memoryShare.update({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } }, data: { role: 'writer' } });
    const e = hours(6).toISOString();
    const res = await run(END_ONLY, { m: P.id, g: ben.id, e }, ada.id);
    expect(res.errors).toBeUndefined();
    expect(res.data.updateMemoryShareRole.memoryShare.role).toBe('writer');
    expect(new Date(res.data.updateMemoryShareRole.memoryShare.endsAt).toISOString()).toBe(e);
    expect((await row()).role).toBe('writer');
  });

  it('a query with neither role nor endsAt answers BAD_USER_INPUT', async () => {
    const res = await run(NEITHER, { m: P.id, g: ben.id }, ada.id);
    expect(res.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(await row()).toMatchObject({ role: 'reader', endsAt: null });
  });
});

describe('#7258 updateMemoryShareRole without a role', () => {
  it('SDL: role is optional, endsAt unchanged', () => {
    const schema = buildSchema(typeDefs);
    expect(validateSchema(schema)).toEqual([]);
    const arg = (schema.getMutationType()!.getFields().updateMemoryShareRole.args).find((a) => a.name === 'role')!;
    expect(String(arg.type)).toBe('MemoryShareRole');
  });

  it('an end-time change with no role leaves the stored role, including one another write changed after the caller read it', async () => {
    // The caller read "reader"; another tab then made the share a writer; the end-time save must not put "reader" back.
    await db.memoryShare.update({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } }, data: { role: 'writer' } });
    const end = hours(24);
    const { memoryShare } = await update({ endsAt: end });
    expect(memoryShare.role).toBe('writer');
    const after = await row();
    expect(after.role).toBe('writer');
    expect(after.endsAt?.getTime()).toBe(end.getTime());
    expect(after.updatedBy).toBe(ada.id);
  });

  it('endsAt: null with no role clears the end time and keeps the role', async () => {
    await db.memoryShare.update({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } }, data: { role: 'writer', endsAt: hours(5) } });
    await update({ endsAt: null });
    expect(await row()).toMatchObject({ role: 'writer', endsAt: null });
  });

  it('role null is the same as role left out', async () => {
    await update({ role: null, endsAt: hours(3) });
    expect(await row()).toMatchObject({ role: 'reader' });
  });

  it('a role with no endsAt still changes only the role (as before)', async () => {
    const end = hours(9);
    await update({ endsAt: end });
    await update({ role: 'writer' });
    const after = await row();
    expect(after.role).toBe('writer');
    expect(after.endsAt?.getTime()).toBe(end.getTime());
  });

  it('neither role nor endsAt is refused BAD_USER_INPUT and nothing is written', async () => {
    const before = await row();
    await expect(update({})).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(update({ role: null })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await row()).toEqual(before);
  });

  it('a past end time with no role is refused BAD_USER_INPUT and nothing is written', async () => {
    const before = await row();
    await expect(update({ endsAt: new Date(Date.now() - 1000) })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await row()).toEqual(before);
  });

  it('an unknown share is MemoryShareNotFoundError with or without a role', async () => {
    const miss = (args: Record<string, unknown>) =>
      M.updateMemoryShareRole(null, { memoryRef: P.id, granteeRef: cat.id, ...args }, ctx(ada.id)).catch((e: any) => e.extensions?.code);
    expect(await miss({ role: 'writer' })).toBe('MemoryShareNotFoundError');
    expect(await miss({ endsAt: hours(2) })).toBe('MemoryShareNotFoundError');
  });

  it('a non-owner is refused the same way with or without a role, and neither-omitted does not unmask the share', async () => {
    const outcome = (args: Record<string, unknown>) =>
      update(args, cat.id).then(() => 'ok', (e: any) => `${e.extensions?.code}|${e.message}`);
    const withRole = await outcome({ role: 'writer' });
    expect(withRole).toMatch(/^FORBIDDEN/);
    expect(await outcome({ endsAt: hours(2) })).toBe(withRole);
    expect(await outcome({})).toBe(withRole);
    expect(await row()).toMatchObject({ role: 'reader', endsAt: null });
  });

  // #7340: the principal gate (`requireMemorySharePrincipal`, at the resolver and again inside the transaction) judges the
  // caller, not the shape of the arguments. A grantee reads the memory through the share, so only that gate stops them
  // moving their own end time when `role` is left out: skipping it at both sites must turn these red.
  it('a grantee cannot move or clear their own share end time with no role: FORBIDDEN, and the row is unchanged', async () => {
    const end = hours(5);
    await db.memoryShare.update({ where: { memoryId_granteeId: { memoryId: P.id, granteeId: ben.id } }, data: { role: 'writer', endsAt: end } });
    const before = await row();
    for (const args of [{ endsAt: hours(48) }, { endsAt: null }]) {
      await expect(update(args, ben.id)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(await row()).toEqual(before);
    }
  });
});
