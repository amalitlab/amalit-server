/**
 * hadron-server#7194: `admin:first-admin`, the operator script that makes the first platform administrator
 * (QQQ ruled `script`, 2026-12-19). The testable core is `promoteFirstAdmin`; the thin CLI is
 * `scripts/admin-first-admin.ts`.
 *
 * Contract (Logan's delta, Xabat's CHECKED comment): grants `[ADMIN]` only, to the one user with the given email
 * (case-insensitive); refuses when a NOT soft-deleted OWNER or ADMIN exists, for an unknown or soft-deleted email,
 * and for a BILLING user, writing nothing; one transaction under an advisory lock; one
 * `user.roles.changed actor=host-script` line after commit and none on a refusal; `users.updated_by = 'host-script'`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import {
  FirstAdminError, FIRST_ADMIN_LOCK_KEY, parseFirstAdminArgs, promoteFirstAdmin,
} from './firstAdmin.js';

let logSpy: ReturnType<typeof vi.spyOn>;
const roleLines = () =>
  logSpy.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith('user.roles.changed'));

async function mkUser(email: string | null, extra: Record<string, unknown> = {}) {
  const id = generateId();
  return db.user.create({ data: { id, email, handle: `u${id.slice(-8).toLowerCase()}`, ...extra } });
}
const rolesOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).roles;

beforeEach(async () => {
  await cleanDb(db);
  logSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => logSpy.mockRestore());

describe('promotes', () => {
  it('a READER becomes [ADMIN], with the audit line and the updated_by stamp', async () => {
    const u = await mkUser('first@example.com');
    const res = await promoteFirstAdmin(db, { email: 'first@example.com' });
    expect(res).toMatchObject({ user: { id: u.id }, before: ['READER'], after: ['ADMIN'] });
    const row = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(row.roles).toEqual(['ADMIN']);
    expect(row.updatedBy).toBe('host-script');
    expect(roleLines()).toEqual([`user.roles.changed actor=host-script target=${u.id} before=READER after=ADMIN`]);
  });

  it('matches the email case-insensitively and trimmed', async () => {
    const u = await mkUser('first@example.com');
    await promoteFirstAdmin(db, { email: '  First@Example.COM ' });
    expect(await rolesOf(u.id)).toEqual(['ADMIN']);
  });

  it('writes no email, handle or name on the line', async () => {
    await mkUser('first@example.com', { name: 'Fiona First' });
    await promoteFirstAdmin(db, { email: 'first@example.com' });
    expect(roleLines().join('\n')).not.toMatch(/first@example|Fiona/);
  });

  it('sets no organization membership', async () => {
    await mkUser('first@example.com');
    await promoteFirstAdmin(db, { email: 'first@example.com' });
    expect(await db.orgMember.count()).toBe(0);
  });

  it('succeeds when the only ADMIN is soft-deleted (Vera\'s reading of cor:dmo:010:01, not a ruling)', async () => {
    await mkUser('gone@example.com', { roles: ['ADMIN'], deletedAt: new Date() });
    const u = await mkUser('first@example.com');
    await promoteFirstAdmin(db, { email: 'first@example.com' });
    expect(await rolesOf(u.id)).toEqual(['ADMIN']);
  });
});

describe('refusals write nothing', () => {
  async function refused(email: string, pattern: RegExp) {
    const before = await db.user.findMany({ orderBy: { id: 'asc' } });
    await expect(promoteFirstAdmin(db, { email })).rejects.toThrow(FirstAdminError);
    await expect(promoteFirstAdmin(db, { email })).rejects.toThrow(pattern);
    expect(await db.user.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(roleLines()).toEqual([]);
  }

  it('an active ADMIN exists, and it is not named', async () => {
    await mkUser('boss@example.com', { roles: ['ADMIN'] });
    await mkUser('first@example.com');
    await refused('first@example.com', /administrator already exists/);
    await expect(promoteFirstAdmin(db, { email: 'first@example.com' })).rejects.not.toThrow(/boss@example/);
  });

  it('an active OWNER exists', async () => {
    await mkUser('boss@example.com', { roles: ['OWNER'] });
    await mkUser('first@example.com');
    await refused('first@example.com', /administrator already exists/);
  });

  it('an unknown email (the script never creates a user)', async () => {
    await refused('nobody@example.com', /no user has this email.*sign in once/s);
    expect(await db.user.count()).toBe(0);
  });

  it('a soft-deleted user', async () => {
    await mkUser('gone@example.com', { deletedAt: new Date() });
    await refused('gone@example.com', /no user has this email|deleted/);
  });

  it('a BILLING user', async () => {
    await mkUser('pay@example.com', { roles: ['BILLING'] });
    await refused('pay@example.com', /BILLING/);
  });

  it('an empty email', async () => {
    await expect(promoteFirstAdmin(db, { email: '   ' })).rejects.toThrow(FirstAdminError);
  });
});

describe('concurrency', () => {
  it('two concurrent runs for different users make exactly one administrator', async () => {
    const a = await mkUser('a@example.com');
    const b = await mkUser('b@example.com');
    const results = await Promise.allSettled([
      promoteFirstAdmin(db, { email: 'a@example.com' }),
      promoteFirstAdmin(db, { email: 'b@example.com' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const roles = await Promise.all([a, b].map((u) => rolesOf(u.id)));
    expect(roles.filter((r) => r.includes('ADMIN'))).toHaveLength(1);
    expect(roleLines()).toHaveLength(1);
  });

  it('the count is taken under the lock: a run that waits for it judges the administrator committed meanwhile', async () => {
    await mkUser('first@example.com');
    const rival = await mkUser('rival@example.com');
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    // A rival writer on its own connection holds the same lock key, makes an ADMIN, and commits only after the run started.
    const rivalTx = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${FIRST_ADMIN_LOCK_KEY}))`;
      locked();
      await held;
      await tx.user.update({ where: { id: rival.id }, data: { roles: ['ADMIN'] } });
    }, { timeout: 20000 });
    await lockTaken;
    let settled = false;
    const run = promoteFirstAdmin(db, { email: 'first@example.com' }).then(
      () => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(settled, 'the run waits for the advisory lock').toBe(false);
    release();
    await rivalTx;
    await run;
    const first = await db.user.findFirstOrThrow({ where: { email: 'first@example.com' } });
    expect(first.roles).toEqual(['READER']);
    expect(roleLines()).toEqual([]);
  });
});

describe('arguments', () => {
  it('parses --email in both forms and --help', () => {
    expect(parseFirstAdminArgs(['--email', 'a@example.com'])).toMatchObject({ email: 'a@example.com', help: false });
    expect(parseFirstAdminArgs(['--email=a@example.com'])).toMatchObject({ email: 'a@example.com' });
    expect(parseFirstAdminArgs(['-h'])).toMatchObject({ help: true });
  });

  it('refuses a missing value, an unknown argument, a repeated --email and a missing --email', () => {
    expect(() => parseFirstAdminArgs(['--email'])).toThrow(FirstAdminError);
    expect(() => parseFirstAdminArgs(['--handle', 'x'])).toThrow(FirstAdminError);
    expect(() => parseFirstAdminArgs(['--email', 'a@example.com', '--email', 'b@example.com'])).toThrow(FirstAdminError);
    expect(() => parseFirstAdminArgs([])).toThrow(FirstAdminError);
  });
});
