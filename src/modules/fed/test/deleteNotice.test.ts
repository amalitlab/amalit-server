/**
 * amalit-server#8936 (S11): "Delete my account" on a server that has joined a registry. Deleting is local: the registry is told nothing, the
 * name stays released here, and the person (or, after an administrator's deletion, the mail) names the servers this one issued links to and
 * no others. The release reason `deletion` is recorded only for an account that had a stored receipt (QAIV, #8927 point 3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeRegistry } from '@amalit/registry-client/fake';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { decryptToken } from '../../../shared/lib/tokenCrypto.js';
import { deleteUserAccount } from '../../auth/controller/operations/deleteUser.js';
import { processUserDeletionNotices } from '../../auth/jobs/sendUserDeletionNotices.js';
import { accountDeletionNoticeContent, deletionServerLabel } from '../../auth/auth/email.js';
import type { LinkedServer } from '../../auth/needs.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';
import { joinRegistry } from './joinRegistry.js';
import { account, HERE, linkTarget, openClaim } from './registryAccountFixture.js';

// The provider is the one stub: the tests below send through the real default sender of the job (Jibril's P2 on the carry).
const providerSend = vi.hoisted(() => vi.fn());
vi.mock('resend', () => ({ Resend: class { emails = { send: providerSend }; } }));

const realFetch = globalThis.fetch;
let fake: FakeRegistry;
/** The directory fetch of the setup is not the deletion's. */
let callsBefore = 0;
beforeEach(async () => {
  await cleanDb(db);
  fillFedSlots();
  fake = await joinRegistry();
  globalThis.fetch = fake.fetch;
  setRegistryClientForTests(null);
  await fake.addServer({ id: 'b', url: 'https://b.example.test' });
  await fake.addServer({ id: 'c', url: 'https://c.example.test' });
  await fake.addServer({ id: 'd', url: 'https://d.example.test' });
  await refreshDirectory(db);
  callsBefore = fake.calls().length;
});
afterEach(() => { globalThis.fetch = realFetch; setRegistryClientForTests(null); vi.unstubAllEnvs(); fillFedSlots(); });

const admin = async () => (await db.user.create({ data: { id: generateId(), email: `${generateId()}@s11.test`, roles: ['ADMIN'] } })).id;
const selfDelete = (id: string) => deleteUserAccount(db, { targetUserId: id, actorUserId: id });
const adminDelete = async (id: string) => { await db.user.update({ where: { id }, data: { email: `${generateId()}@s11.test` } }); return deleteUserAccount(db, { targetUserId: id, actorUserId: await admin(), reason: 'spam' }); };
/** A person with a stored receipt held here and links issued to `b` and `c` (not `d`). */
async function linked(handle: string) {
  const a = await account(handle, { identity: handle.length, holder: HERE });
  await db.user.update({ where: { id: a.id }, data: { registrySuspendedAt: null } });
  await linkTarget(a.id, 'b'); await linkTarget(a.id, 'c');
  return a;
}
const noticeOf = () => db.userDeletionNotice.findFirstOrThrow();
const release = async (principalId: string) => (await db.principal.findUniqueOrThrow({ where: { id: principalId } })).releaseReason;

describe('#8936 deleting sends nothing to the registry', () => {
  it('the registry sees no call across the deletion, the notice job and the mail', async () => {
    const ana = await linked('s11-ana');
    const sent: Array<{ to: string; servers?: unknown }> = [];
    await adminDelete(ana.id);
    await processUserDeletionNotices(db, { configured: () => true, send: async (to, _act, notice) => { sent.push({ to, servers: notice?.linkedServersCiphertext ? JSON.parse(decryptToken(notice.linkedServersCiphertext)) : undefined }); } });
    expect(sent).toHaveLength(1);
    expect(fake.calls().slice(callsBefore)).toEqual([]);
    expect(await db.principal.findUniqueOrThrow({ where: { id: ana.principalId } })).toMatchObject({ name: 's11-ana', status: 'released' });
  });
});

describe('#8936 the mail after an administrator deletes the account', () => {
  it('names each server a link was issued to, and no other; a server that left the directory by its id', async () => {
    const ana = await linked('s11-bo');
    await linkTarget(ana.id, 'gone-server');
    const sent: Array<LinkedServer[] | undefined> = [];
    await adminDelete(ana.id);
    await processUserDeletionNotices(db, { configured: () => true, send: async (_to, _act, notice) => { sent.push(notice?.linkedServersCiphertext ? JSON.parse(decryptToken(notice.linkedServersCiphertext)) : undefined); } });
    expect(sent).toEqual([[
      { id: 'b', url: 'https://b.example.test' }, { id: 'c', url: 'https://c.example.test' }, { id: 'gone-server', url: null },
    ]]);
    const html = accountDeletionNoticeContent({ registry: true, server: deletionServerLabel(), linkedServers: sent[0] }).html;
    // The server by its address, not the product's name: `Amalit` is the same on every server (Victor's FIT).
    expect(html).toContain('<p>This deleted your account on eu only.</p>');
    expect(html).not.toContain('on Amalit only');
    expect(html).toContain('You asked for a link from here to:');
    expect(html).toContain('https://b.example.test');
    expect(html).toContain('gone-server');
    expect(html).not.toContain('https://d.example.test');
    expect(html).toContain('If you have an account on any of these servers, sign in there to delete it too.');
  });

  it('an address is escaped in the mail', () => {
    const html = accountDeletionNoticeContent({ registry: true, linkedServers: [{ id: 'x', url: 'https://<b>"x"</b>.test' }] }).html;
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });

  it('the server label is BASE_URL when it is an http(s) address (a trailing slash is kept as set), else the registry id; the mail escapes it (#10119)', () => {
    expect(deletionServerLabel({ BASE_URL: ' https://eu.example.test/ ' } as never)).toBe('https://eu.example.test/');
    expect(accountDeletionNoticeContent({ registry: true, server: deletionServerLabel({ BASE_URL: 'https://eu.example.test/' } as never) }).html)
      .toContain('<p>This deleted your account on https://eu.example.test/ only.</p>');
    expect(deletionServerLabel({ BASE_URL: 'eu.example.test' } as never)).toBe('this server');
    expect(deletionServerLabel({ ...process.env, BASE_URL: 'eu.example.test' })).toBe('eu');
    const tricky = 'https://a.test/?x=1&y=<b>';
    const html = accountDeletionNoticeContent({ registry: true, server: deletionServerLabel({ BASE_URL: tricky } as never) }).html;
    expect(html).toContain('on https://a.test/?x=1&amp;y=&lt;b&gt; only.');
    expect(html).not.toContain('<b>');
    expect(accountDeletionNoticeContent({ registry: true }).html).toContain('on this server only.');
  });

  it('an island mail does not read the server label at all: a BASE_URL set on an island appears nowhere in it (#10119)', () => {
    const html = accountDeletionNoticeContent({ registry: false, server: 'https://leak.example.test' }).html;
    expect(html).not.toContain('leak.example.test');
    expect(html).not.toContain('This deleted your account on');
  });

  it('an account with no link, and an island, get no list', () => {
    expect(accountDeletionNoticeContent({ registry: true, linkedServers: [] }).html).not.toContain('You asked for a link');
    const island = accountDeletionNoticeContent({ registry: false, linkedServers: [{ id: 'b', url: 'https://b.example.test' }] }).html;
    expect(island).not.toContain('You asked for a link');
    expect(island).not.toContain('this server only');
  });

  it('the list is stored encrypted, the link rows are gone, and the sent notice holds no list', async () => {
    const ana = await linked('s11-cy');
    await adminDelete(ana.id);
    expect(await db.registryLinkTarget.count({ where: { userId: ana.id } })).toBe(0);
    const pending = await noticeOf();
    expect(pending.linkedServersCiphertext).not.toBeNull();
    expect(pending.linkedServersCiphertext).not.toContain('example.test');
    expect(JSON.parse(decryptToken(pending.linkedServersCiphertext!))).toEqual([
      { id: 'b', url: 'https://b.example.test' }, { id: 'c', url: 'https://c.example.test' },
    ]);
    await processUserDeletionNotices(db, { configured: () => true, send: async () => {} });
    expect(await noticeOf()).toMatchObject({ status: 'SENT', linkedServersCiphertext: null, recipientCiphertext: null });
  });

  it('an unavailable notice clears the list with the address', async () => {
    const ana = await linked('s11-di');
    await adminDelete(ana.id);
    await processUserDeletionNotices(db, { configured: () => false, send: async () => {} });
    expect(await noticeOf()).toMatchObject({ status: 'UNAVAILABLE', linkedServersCiphertext: null });
  });

  it('an account with no link leaves no list in its notice', async () => {
    const ed = await account('s11-ed', { identity: 3, holder: HERE });
    await adminDelete(ed.id);
    expect((await noticeOf()).linkedServersCiphertext).toBeNull();
  });

  it('an island stores no list even when link rows exist', async () => {
    const ana = await linked('s11-kit');
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    await adminDelete(ana.id);
    expect((await noticeOf()).linkedServersCiphertext).toBeNull();
  });

  it('a self-delete sends no mail and stores no list', async () => {
    const fa = await linked('s11-fa');
    await selfDelete(fa.id);
    expect(await db.userDeletionNotice.count()).toBe(0);
    expect(await db.registryLinkTarget.count({ where: { userId: fa.id } })).toBe(0);
  });
});

describe('#8936 the release reason `deletion` needs a stored receipt (QAIV)', () => {
  it('a deleted account with a stored receipt carries `deletion`', async () => {
    const ana = await account('s11-gu', { identity: 5, holder: HERE });
    await selfDelete(ana.id);
    expect(await release(ana.principalId)).toBe('deletion');
  });

  it('an identity id and an open claim but no receipt carries none', async () => {
    const ana = await account('s11-hu', { identity: 6 });
    await openClaim('s11-hu-claim', { identityId: ana.identityId });
    await selfDelete(ana.id);
    expect(await release(ana.principalId)).toBeNull();
  });

  it('an account with no identity id carries none', async () => {
    const ana = await account('s11-ivy');
    await selfDelete(ana.id);
    expect(await release(ana.principalId)).toBeNull();
  });

  it('an island account carries none', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    const ana = await account('s11-jo');
    await selfDelete(ana.id);
    expect(await release(ana.principalId)).toBeNull();
    expect(await db.registryLinkTarget.count()).toBe(0);
  });
});

describe('#8936 the job\'s own sender (not a stub) builds the scope from the row and the mode', () => {
  beforeEach(() => {
    providerSend.mockReset();
    providerSend.mockResolvedValue({ data: { id: 'm1' }, error: null });
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    vi.stubEnv('EMAIL_FROM', 'Amalit <no-reply@s11.test>');
  });
  const mailHtml = () => (providerSend.mock.calls[0]![0] as { html: string }).html;

  it('on a registry server the mail names this server and the servers of the stored list', async () => {
    const ana = await linked('s11-lu');
    await adminDelete(ana.id);
    await processUserDeletionNotices(db);
    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(mailHtml()).toContain('This deleted your account on');
    expect(mailHtml()).toContain('https://b.example.test');
    expect(mailHtml()).toContain('https://c.example.test');
    expect(mailHtml()).not.toContain('https://d.example.test');
    expect(await noticeOf()).toMatchObject({ status: 'SENT', linkedServersCiphertext: null });
  });

  it('an account with no link gets the registry wording and no list', async () => {
    const ed = await account('s11-mo', { identity: 5, holder: HERE });
    await adminDelete(ed.id);
    await processUserDeletionNotices(db);
    expect(mailHtml()).toContain('This deleted your account on');
    expect(mailHtml()).not.toContain('You asked for a link');
  });

  it('a server that left the registry before the send says nothing of scope and lists nothing', async () => {
    const ana = await linked('s11-ny');
    await adminDelete(ana.id);
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    await processUserDeletionNotices(db);
    expect(providerSend).toHaveBeenCalledTimes(1);
    expect(mailHtml()).not.toContain('This deleted your account on');
    expect(mailHtml()).not.toContain('https://b.example.test');
  });

  it('a list that cannot be read is an empty list: the notice is sent without it, and the failure is logged as a code, never the ciphertext (#10119)', async () => {
    const { encryptToken } = await import('../../../shared/lib/tokenCrypto.js');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bad = ['not-a-ciphertext-at-all', encryptToken('{"this is": not json')];
    for (const [i, ciphertext] of bad.entries()) {
      providerSend.mockClear(); logged.mockClear();
      const ana = await linked(`s11-ur${i}`);
      await adminDelete(ana.id);
      await db.userDeletionNotice.updateMany({ where: { status: 'PENDING' }, data: { linkedServersCiphertext: ciphertext } });
      await processUserDeletionNotices(db);
      expect(providerSend).toHaveBeenCalledTimes(1);
      expect(mailHtml()).toContain('This deleted your account on');
      expect(mailHtml()).not.toContain('You asked for a link');
      expect(await db.userDeletionNotice.findFirstOrThrow({ orderBy: { createdAt: 'desc' } })).toMatchObject({ status: 'SENT', attempts: 1, linkedServersCiphertext: null });
      const lines = logged.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
      expect(lines).toContain('linked-servers-unreadable');
      expect(lines).not.toContain(ciphertext);
      // Nor the text the ciphertext held, which a JSON parse error quotes (the addresses of the list): only the code is logged.
      expect(lines).not.toMatch(/not json|this is/);
    }
    logged.mockRestore();
  });

  it('a list longer than 20 names the first 20 in the mail and counts the rest: "and N more" (#10119)', async () => {
    const { encryptToken } = await import('../../../shared/lib/tokenCrypto.js');
    const ana = await linked('s11-cap');
    await adminDelete(ana.id);
    const many = Array.from({ length: 23 }, (_, i) => ({ id: `srv-${String(i).padStart(2, '0')}`, url: null }));
    await db.userDeletionNotice.updateMany({ data: { linkedServersCiphertext: encryptToken(JSON.stringify(many)) } });
    await processUserDeletionNotices(db);
    expect(mailHtml()).toContain('srv-19');
    expect(mailHtml()).not.toContain('srv-20');
    expect(mailHtml()).toContain('<li>and 3 more</li>');
    expect(mailHtml().match(/<li>/g)).toHaveLength(21);
  });

  it('a list that is not a list is ignored, entries without an id are dropped and a non-string address reads as none', async () => {
    const ana = await linked('s11-op');
    await adminDelete(ana.id);
    const { encryptToken } = await import('../../../shared/lib/tokenCrypto.js');
    await db.userDeletionNotice.updateMany({ data: { linkedServersCiphertext: encryptToken(JSON.stringify([{ id: 'b', url: 7 }, { url: 'https://x.example.test' }, null, 'c'])) } });
    await processUserDeletionNotices(db);
    expect(mailHtml()).toContain('You asked for a link from here to');
    expect(mailHtml()).not.toContain('x.example.test');
    providerSend.mockClear();
    const bo = await linked('s11-pq');
    await adminDelete(bo.id);
    await db.userDeletionNotice.updateMany({ where: { status: 'PENDING' }, data: { linkedServersCiphertext: encryptToken(JSON.stringify({ id: 'b' })) } });
    await processUserDeletionNotices(db);
    expect(mailHtml()).not.toContain('You asked for a link');
  });
});
