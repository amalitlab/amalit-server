/**
 * amalit-server#8930 (S6, QAMM) — the operator renames the root of an account whose name the registry refuses: locally only, only a name the preflight lists,
 * and the person is told their new handle.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => vi.fn(async (_m: { to: string; subject: string; html: string }) => ({ data: { id: 'm1' }, error: null })));
vi.mock('resend', () => ({ Resend: class { emails = { send: sent }; } }));

import { db } from '../src/shared/integrations/db/client.js';
import { createDbOrgMember } from '../src/shared/test/helpers.js';
import { joinFake, leaveFake, orgWithPrincipal, orgWithoutPrincipal, takeAtOtherServer, userWithPrincipal, userWithoutPrincipal, type Joined } from '../src/modules/fed/test/registryS6Fixture.js';
import { renameRootCli } from './admin-registry-rename-root.js';
import { renameRefusedRoot } from '../src/modules/fed/lib/registryRename.js';

let j: Joined;
beforeEach(async () => {
  j = await joinFake();
  sent.mockClear();
  process.env.RESEND_API_KEY = 'test-key';
  process.env.EMAIL_FROM = 'noreply@example.test';
});
afterEach(() => { leaveFake(); });

const run = async (argv: string[]) => {
  const lines: string[] = [];
  const code = await renameRootCli(db, argv, (l) => lines.push(l));
  return { code, out: lines.join('\n') };
};
const onlyChecks = () => j.paths.every((p) => p === '/v1/names/check');

describe('admin:registry-rename-root', () => {
  it('renames locally and claims nothing: no reserve, confirm or report call', async () => {
    const u = await userWithPrincipal('contested', { email: 'p@example.test' });
    await takeAtOtherServer(j, 'contested');
    j.paths.length = 0;
    const r = await run(['--principal', u.principalId, '--to', 'freshname']);
    expect(r.code).toBe(0);
    const user = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(user.handle).toBe('freshname');
    expect(user.principalId).not.toBe(u.principalId);
    expect(await db.principal.findUniqueOrThrow({ where: { id: u.principalId } })).toMatchObject({ status: 'released', releaseReason: 'rename' });
    expect(await db.principal.findUniqueOrThrow({ where: { id: user.principalId! } })).toMatchObject({ name: 'freshname', status: 'active' });
    expect(onlyChecks()).toBe(true);
    expect(j.reserved).toEqual([]);
    expect(await db.registryClaim.count()).toBe(0);
    expect(await db.registryReceipt.count()).toBe(0);
  });

  it('to a generated name when --to is not given, one the registry would take', async () => {
    const u = await userWithPrincipal('tmp-abc123', { email: 'q@example.test' });
    const r = await run(['--principal', u.principalId]);
    expect(r.code).toBe(0);
    const user = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(user.handle.startsWith('tmp-')).toBe(false);
    expect(j.fake.nameState(user.handle)).toBe('free');
  });

  it('the person is sent the S3b email with the new handle', async () => {
    const u = await userWithPrincipal('contested2', { email: 'person@example.test' });
    await takeAtOtherServer(j, 'contested2');
    await run(['--principal', u.principalId, '--to', 'brandnew']);
    expect(sent).toHaveBeenCalledTimes(1);
    const mail = sent.mock.calls[0]![0];
    expect(mail.to).toBe('person@example.test');
    expect(mail.subject).toMatch(/handle changed/);
    expect(mail.html).toContain('brandnew');
  });

  it('an organization\'s owners with an address are sent it, and an owner with none is not', async () => {
    const o = await orgWithPrincipal('contestedorg');
    const withMail = await userWithPrincipal('owner1', { email: 'owner@example.test' });
    const noMail = await userWithPrincipal('owner2', { email: null });
    await createDbOrgMember(db, o.id, withMail.id, 'OWNER');
    await createDbOrgMember(db, o.id, noMail.id, 'OWNER');
    await takeAtOtherServer(j, 'contestedorg', 'org');
    const r = await run(['--principal', o.principalId, '--to', 'neworgurn']);
    expect(r.code).toBe(0);
    expect((await db.organization.findUniqueOrThrow({ where: { id: o.id } })).urn).toBe('neworgurn');
    expect(sent.mock.calls.map((c) => c[0].to)).toEqual(['owner@example.test']);
    expect(sent.mock.calls[0]![0].html).toContain('neworgurn');
  });

  it('with no address nothing is sent, and the rename still happens', async () => {
    const u = await userWithPrincipal('contested3', { email: null });
    await takeAtOtherServer(j, 'contested3');
    const r = await run(['--principal', u.principalId, '--to', 'quietnew']);
    expect(r.code).toBe(0);
    expect(sent).not.toHaveBeenCalled();
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('quietnew');
  });

  it('is refused for a principal that has a receipt', async () => {
    const u = await userWithPrincipal('claimed1');
    await db.registryReceipt.create({ data: { principalId: u.principalId, receipt: 'r', hops: [], holderServer: 'eu' } });
    await takeAtOtherServer(j, 'claimed1');
    const r = await run(['--principal', u.principalId, '--to', 'other']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/has-receipt/);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('claimed1');
  });

  it('is refused for a principal with an open claim', async () => {
    const u = await userWithPrincipal('claimopen1');
    await db.registryClaim.create({ data: { reservation: 'tok-1', name: 'claimopen1', kind: 'user', principalId: u.principalId } });
    await takeAtOtherServer(j, 'claimopen1');
    const r = await run(['--principal', u.principalId, '--to', 'other1']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/open-claim/);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('claimopen1');
  });

  it('checks again under the owner\'s lock: a receipt or an open claim that lands after the checks refuses the rename, and nothing changes', async () => {
    const a = await userWithPrincipal('landsreceipt');
    const b = await userWithPrincipal('landsclaim');
    await takeAtOtherServer(j, 'landsreceipt');
    await takeAtOtherServer(j, 'landsclaim');
    await expect(renameRefusedRoot(db, { principalId: a.principalId }, { to: 'fresha', beforeRename: async () => { await db.registryReceipt.create({ data: { principalId: a.principalId, receipt: 'r', hops: [], holderServer: 'eu' } }); } })).rejects.toMatchObject({ why: 'has-receipt' });
    await expect(renameRefusedRoot(db, { principalId: b.principalId }, { to: 'freshb', beforeRename: async () => { await db.registryClaim.create({ data: { reservation: 'tok-2', name: 'landsclaim', kind: 'user', principalId: b.principalId } }); } })).rejects.toMatchObject({ why: 'open-claim' });
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).handle).toBe('landsreceipt');
    expect((await db.user.findUniqueOrThrow({ where: { id: b.id } })).handle).toBe('landsclaim');
  });

  it('holds the owner\'s row (FOR UPDATE): a receipt committed by a concurrent transaction is seen, not renamed over', async () => {
    const u = await userWithPrincipal('lockedrename');
    await takeAtOtherServer(j, 'lockedrename');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const hasLock = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT id FROM users WHERE id = '${u.id}' FOR UPDATE`);
      locked();
      await gate;
      await tx.registryReceipt.create({ data: { principalId: u.principalId, receipt: 'r', hops: [], holderServer: 'eu' } });
    });
    await hasLock;
    let done = false;
    const rename = renameRefusedRoot(db, { principalId: u.principalId }, { to: 'lockedrenamed', beforeRename: async () => undefined }).then(() => { done = true; }, (e) => { done = true; throw e; });
    rename.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 700));
    expect(done).toBe(false);
    release();
    await holder;
    await expect(rename).rejects.toMatchObject({ why: 'has-receipt' });
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('lockedrename');
  }, 30_000);

  it('holds the organization\'s row too (FOR UPDATE): a receipt committed by a concurrent transaction is seen, not renamed over', async () => {
    const o = await orgWithPrincipal('lockedorgrename');
    await takeAtOtherServer(j, 'lockedorgrename', 'org');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const hasLock = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(`SELECT id FROM organizations WHERE id = '${o.id}' FOR UPDATE`);
      locked();
      await gate;
      await tx.registryReceipt.create({ data: { principalId: o.principalId, receipt: 'r', hops: [], holderServer: 'eu' } });
    });
    await hasLock;
    let done = false;
    const rename = renameRefusedRoot(db, { principalId: o.principalId }, { to: 'lockedorgrenamed', beforeRename: async () => undefined }).then(() => { done = true; }, (e) => { done = true; throw e; });
    rename.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 700));
    expect(done).toBe(false);
    release();
    await holder;
    await expect(rename).rejects.toMatchObject({ why: 'has-receipt' });
    expect((await db.organization.findUniqueOrThrow({ where: { id: o.id } })).urn).toBe('lockedorgrename');
  }, 30_000);

  it('checks an organization again in its own transaction: a receipt or an open claim that lands after the outer check refuses the rename, and nothing changes', async () => {
    const a = await orgWithPrincipal('orglandsreceipt');
    const b = await orgWithPrincipal('orglandsclaim');
    await takeAtOtherServer(j, 'orglandsreceipt', 'org');
    await takeAtOtherServer(j, 'orglandsclaim', 'org');
    // `beforeRename` runs after the outer check and before the transaction, so only the transaction's own check can see these.
    await expect(renameRefusedRoot(db, { principalId: a.principalId }, { to: 'orgfresha', beforeRename: async () => { await db.registryReceipt.create({ data: { principalId: a.principalId, receipt: 'r', hops: [], holderServer: 'eu' } }); } })).rejects.toMatchObject({ why: 'has-receipt' });
    await expect(renameRefusedRoot(db, { principalId: b.principalId }, { to: 'orgfreshb', beforeRename: async () => { await db.registryClaim.create({ data: { reservation: 'tok-org-2', name: 'orglandsclaim', kind: 'org', principalId: b.principalId } }); } })).rejects.toMatchObject({ why: 'open-claim' });
    expect((await db.organization.findUniqueOrThrow({ where: { id: a.id } })).urn).toBe('orglandsreceipt');
    expect((await db.organization.findUniqueOrThrow({ where: { id: b.id } })).urn).toBe('orglandsclaim');
  });

  it('an open claim that names the OLD principal (previousPrincipalId), not the new one, refuses the rename', async () => {
    const u = await userWithPrincipal('claimsprevious');
    const other = await userWithPrincipal('claimsother');
    await takeAtOtherServer(j, 'claimsprevious');
    await db.registryClaim.create({ data: { reservation: 'tok-prev-1', name: 'claimsprevious', kind: 'user', principalId: other.principalId, previousPrincipalId: u.principalId } });
    const r = await run(['--principal', u.principalId, '--to', 'prevrefused']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/open-claim/);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('claimsprevious');
  });

  it('a user or an organization row deleted between the checks and the transaction answers not-found, and nothing is renamed', async () => {
    const u = await userWithPrincipal('vanishinguser');
    const o = await orgWithPrincipal('vanishingorg');
    await takeAtOtherServer(j, 'vanishinguser');
    await takeAtOtherServer(j, 'vanishingorg', 'org');
    await expect(renameRefusedRoot(db, { principalId: u.principalId }, { to: 'vanishnewuser', beforeRename: async () => { await db.user.update({ where: { id: u.id }, data: { deletedAt: new Date() } }); } })).rejects.toMatchObject({ why: 'not-found' });
    await expect(renameRefusedRoot(db, { principalId: o.principalId }, { to: 'vanishneworg', beforeRename: async () => { await db.organization.update({ where: { id: o.id }, data: { deletedAt: new Date() } }); } })).rejects.toMatchObject({ why: 'not-found' });
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('vanishinguser');
    expect((await db.organization.findUniqueOrThrow({ where: { id: o.id } })).urn).toBe('vanishingorg');
    expect(sent).not.toHaveBeenCalled();
  });

  it('is refused for a user whose stored handle is not URN-legal (it gets a generated handle, it is not a refusal)', async () => {
    const u = await userWithoutPrincipal('not a handle!');
    const r = await run(['--user', u.id, '--to', 'whatever']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/not-listed/);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('not a handle!');
  });

  it('is refused for a name the preflight does not list', async () => {
    const u = await userWithPrincipal('perfectlyfree');
    const r = await run(['--principal', u.principalId, '--to', 'whatever']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/not-listed/);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('perfectlyfree');
    expect(sent).not.toHaveBeenCalled();
  });

  it('is refused for a new name the registry would refuse too', async () => {
    const u = await userWithPrincipal('contested4');
    await takeAtOtherServer(j, 'contested4');
    await takeAtOtherServer(j, 'alsotaken');
    const r = await run(['--principal', u.principalId, '--to', 'alsotaken']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/new-name-refused/);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).handle).toBe('contested4');
  });

  it('renames a user or an organization without a principal row, with --user or --org', async () => {
    const u = await userWithoutPrincipal('bareone', { email: 'bare@example.test' });
    const o = await orgWithoutPrincipal('bareorgx');
    await takeAtOtherServer(j, 'bareone');
    await takeAtOtherServer(j, 'bareorgx', 'org');
    expect((await run(['--user', u.id, '--to', 'bareone2'])).code).toBe(0);
    expect((await run(['--org', o.id, '--to', 'bareorgx2'])).code).toBe(0);
    const user = await db.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(user.handle).toBe('bareone2');
    expect(user.principalId).not.toBeNull();
    expect((await db.organization.findUniqueOrThrow({ where: { id: o.id } })).urn).toBe('bareorgx2');
    expect(onlyChecks()).toBe(true);
    expect(sent.mock.calls.map((c) => c[0].to)).toEqual(['bare@example.test']);
  });

  it('refuses a user or organization without a principal row once a name is not listed, and an unknown id', async () => {
    const u = await userWithoutPrincipal('freebare');
    expect((await run(['--user', u.id])).out).toMatch(/not-listed/);
    expect((await run(['--user', 'nope'])).out).toMatch(/not-found/);
  });

  it('prints a usage line for no target or for two', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['--user', 'a', '--org', 'b'])).code).toBe(2);
  });

  it('the output holds no reservation token', async () => {
    const u = await userWithPrincipal('contested5');
    await takeAtOtherServer(j, 'contested5');
    const r = await run(['--principal', u.principalId, '--to', 'tokenfree']);
    expect(j.tokens).toEqual([]);
    expect(r.out).not.toMatch(/[0-9a-f]{32}/);
  });
});
