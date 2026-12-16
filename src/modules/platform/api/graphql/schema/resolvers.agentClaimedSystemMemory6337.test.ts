/**
 * #6337 — an already-claimed system memory is a typed refusal on `createAgent` and on `updateAgent`'s first attach.
 *
 * Both threw a plain `Error` for a text the deciding transaction of `updateAgent` already raises as `BAD_USER_INPUT`.
 * Per cor:api:260:01 a plain Error is a fault: the caller saw `INTERNAL_SERVER_ERROR` for a refusal of their own input.
 * Only the error type changes; the order of the checks does not: an unreadable claimed memory is still `MEMORY_NOT_FOUND`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

const M = resolvers.Mutation as any;
const CLAIMED = 'This memory is already the system memory of another agent';
// A typed not-found carries `code` on the error, a GraphQLError carries it in `extensions` (the formatter makes both one wire code).
const codeOf = (e: unknown): string | undefined => (e as any)?.extensions?.code ?? (e as any)?.code;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a rejection');
}

let org: { id: string };
let admin: { id: string };
let outsider: { id: string };
let outsiderOrg: { id: string };
let holder: { id: string; systemMemoryId: string | null };
let claimedId: string;

beforeEach(async () => {
  await cleanDb(db);
  const sfx = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'claimed-6337', urn: `claimed-6337-${sfx}.com` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 96337, githubUsername: `claimed-admin-${sfx}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  outsiderOrg = await db.organization.create({ data: { id: generateId(), name: 'claimed-other', urn: `claimed-other-${sfx}.com` } });
  outsider = await db.user.create({ data: { id: generateId(), githubId: 96338, githubUsername: `claimed-out-${sfx}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: outsiderOrg.id, userId: outsider.id, role: 'ADMIN' } });
  holder = await M.createAgent({}, { orgRef: org.id, name: 'Holder' }, ctx(admin.id));
  claimedId = holder.systemMemoryId!;
});

describe('#6337 createAgent naming a claimed system memory', () => {
  it('answers BAD_USER_INPUT with the reason, and creates nothing', async () => {
    const before = await db.agent.count();
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'Second', systemMemoryRef: claimedId }, ctx(admin.id)));
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe(CLAIMED);
    expect(await db.agent.count()).toBe(before);
    expect((await db.agent.findUniqueOrThrow({ where: { id: holder.id } })).systemMemoryId).toBe(claimedId);
  });

  it('a caller who cannot read the claimed memory still gets MEMORY_NOT_FOUND, never the claim', async () => {
    const err = await refusal(M.createAgent({}, { orgRef: outsiderOrg.id, name: 'Probe', systemMemoryRef: claimedId }, ctx(outsider.id)));
    expect(codeOf(err)).toBe('MEMORY_NOT_FOUND');
    expect(err.message).not.toContain('system memory of another agent');
  });
});

describe('#6337 updateAgent first attach of a claimed system memory', () => {
  let second: { id: string };
  beforeEach(async () => {
    second = await M.createAgent({}, { orgRef: org.id, name: 'Second' }, ctx(admin.id));
    // An Agent with no system memory yet: the first-attach path.
    await db.agent.update({ where: { id: second.id }, data: { systemMemoryId: null } });
  });

  it('answers BAD_USER_INPUT with the reason, and changes nothing', async () => {
    const err = await refusal(M.updateAgent({}, { ref: second.id, name: 'Renamed', systemMemoryRef: claimedId }, ctx(admin.id)));
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe(CLAIMED);
    const after = await db.agent.findUniqueOrThrow({ where: { id: second.id } });
    expect(after.systemMemoryId).toBeNull();
    expect(after.name).toBe('Second');
    expect((await db.agent.findUniqueOrThrow({ where: { id: holder.id } })).systemMemoryId).toBe(claimedId);
  });

  it('a caller who cannot read the claimed memory still gets MEMORY_NOT_FOUND', async () => {
    const theirs = await M.createAgent({}, { orgRef: outsiderOrg.id, name: 'Theirs' }, ctx(outsider.id));
    await db.agent.update({ where: { id: theirs.id }, data: { systemMemoryId: null } });
    const err = await refusal(M.updateAgent({}, { ref: theirs.id, systemMemoryRef: claimedId }, ctx(outsider.id)));
    expect(codeOf(err)).toBe('MEMORY_NOT_FOUND');
  });
});
