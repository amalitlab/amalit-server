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
