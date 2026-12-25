import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { resolveUserRef, resolveUserRefOrEmail } from './userRef.js';
import { UserNotFoundError, AmbiguousUserRefError } from '../../../../shared/lib/entityRef/errors.js';

const db = new PrismaClient();

let gid = 950000;

beforeAll(async () => {
  await db.$connect();
});

afterAll(async () => {
  await db.$disconnect();
});

beforeEach(async () => {
  await db.user.deleteMany({ where: { handle: { startsWith: 'userref-test-' } } });
  await db.user.deleteMany({ where: { email: { endsWith: '@userref-email.test' } } });
});

describe('resolveUserRef', () => {
  it('resolves an ID-shaped reference', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-id' },
    });
    expect(await resolveUserRef(db, u.id)).toEqual({ id: u.id });
  });

  it('resolves a hrn:user:<handle> URN', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-handle' },
    });
    expect(await resolveUserRef(db, 'hrn:user:userref-test-handle')).toEqual({ id: u.id });
  });

  it('resolves the legacy urn:user: prefix', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-legacy' },
    });
    expect(await resolveUserRef(db, 'urn:user:userref-test-legacy')).toEqual({ id: u.id });
  });

  it('throws UserNotFoundError on an unknown handle', async () => {
    await expect(resolveUserRef(db, 'hrn:user:userref-test-nobody')).rejects.toBeInstanceOf(
      UserNotFoundError,
    );
  });

  it('throws UserNotFoundError for a soft-deleted user', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-gone', deletedAt: new Date() },
    });
    await expect(resolveUserRef(db, 'hrn:user:userref-test-gone')).rejects.toBeInstanceOf(
      UserNotFoundError,
    );
    expect(u.deletedAt).not.toBeNull();
  });

  it('resolves a soft-deleted user when includeDeleted is true', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-gone-included', deletedAt: new Date() },
    });
    await expect(resolveUserRef(db, u.id, { includeDeleted: true })).resolves.toEqual({ id: u.id });
    await expect(
      resolveUserRef(db, 'hrn:user:userref-test-gone-included', { includeDeleted: true }),
    ).resolves.toEqual({ id: u.id });
  });

  it('accepts a bare handle (a user URN is a single segment, like an org)', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-bare' },
    });
    expect(await resolveUserRef(db, 'userref-test-bare')).toEqual({ id: u.id });
  });

  it('resolves case-insensitively (handles are lowercase-canonical)', async () => {
    const u = await db.user.create({
      data: { githubId: gid++, handle: 'userref-test-ci' },
    });
    expect(await resolveUserRef(db, 'hrn:user:USERREF-TEST-CI')).toEqual({ id: u.id });
    expect(await resolveUserRef(db, 'UserRef-Test-CI')).toEqual({ id: u.id });
  });

  it('DB enforces case-insensitive handle uniqueness (users_handle_lower_uniq)', async () => {
    await db.user.create({ data: { githubId: gid++, handle: 'userref-test-dup' } });
    // A different-case handle has the same lower(handle) → the functional unique
    // index must reject it even though Prisma's plain @unique is case-sensitive.
    await expect(
      db.user.create({ data: { githubId: gid++, handle: 'userref-test-DUP' } }),
    ).rejects.toThrow();
  });
});

// hadron-internal#116 (cor:api:140:00, cor:acl:070:02): an email ref names the address as written.
// `%`, `_` and `\\` are characters of the address, never a pattern; case is ignored only when no
// account holds the exact spelling, and two accounts differing only by case are refused.
describe('resolveUserRefOrEmail matches the email as written', () => {
  const mkEmail = (email: string, handle: string) =>
    db.user.create({ data: { githubId: gid++, handle, email } });

  it('an `_` where the stored address has another character resolves to no one', async () => {
    await mkEmail('secret.person@userref-email.test', 'userref-test-em1');
    await expect(resolveUserRefOrEmail(db, 'secret_person@userref-email.test')).rejects.toBeInstanceOf(
      UserNotFoundError,
    );
  });

  it('a `%` in the ref resolves to no one', async () => {
    await mkEmail('secret.person@userref-email.test', 'userref-test-em2');
    for (const ref of ['s%@userref-email.test', '%@userref-email.test', '%secret.person@userref-email.test']) {
      await expect(resolveUserRefOrEmail(db, ref)).rejects.toBeInstanceOf(UserNotFoundError);
    }
  });

  it('a `\\` in the ref is a character, not an escape', async () => {
    await mkEmail('secret.person@userref-email.test', 'userref-test-em3');
    await expect(resolveUserRefOrEmail(db, 'secret\\.person@userref-email.test')).rejects.toBeInstanceOf(
      UserNotFoundError,
    );
  });

  it('the exact address resolves', async () => {
    const u = await mkEmail('Secret.Person@userref-email.test', 'userref-test-em4');
    await expect(resolveUserRefOrEmail(db, 'Secret.Person@userref-email.test')).resolves.toEqual({ id: u.id });
  });

  it('a case-only difference still resolves when one account matches', async () => {
    const u = await mkEmail('secret.person@userref-email.test', 'userref-test-em5');
    await expect(resolveUserRefOrEmail(db, 'SECRET.PERSON@userref-email.test')).resolves.toEqual({ id: u.id });
  });

  it('an address holding `_` itself still resolves with case ignored', async () => {
    const u = await mkEmail('a_b@userref-email.test', 'userref-test-em6');
    await expect(resolveUserRefOrEmail(db, 'A_B@userref-email.test')).resolves.toEqual({ id: u.id });
  });

  it('two accounts differing only by case are still refused', async () => {
    await mkEmail('dup@userref-email.test', 'userref-test-em7');
    await mkEmail('DUP@userref-email.test', 'userref-test-em8');
    await expect(resolveUserRefOrEmail(db, 'Dup@userref-email.test')).rejects.toBeInstanceOf(AmbiguousUserRefError);
  });

  it('with two accounts differing only by case, each exact spelling resolves to its own account', async () => {
    const lower = await mkEmail('pair@userref-email.test', 'userref-test-em9');
    const upper = await mkEmail('PAIR@userref-email.test', 'userref-test-em10');
    await expect(resolveUserRefOrEmail(db, 'pair@userref-email.test')).resolves.toEqual({ id: lower.id });
    await expect(resolveUserRefOrEmail(db, 'PAIR@userref-email.test')).resolves.toEqual({ id: upper.id });
  });
});
