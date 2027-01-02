/**
 * amalit-server#8936 (S11): the server's own confirmation page for "Delete my account" on a server that has joined a registry. It says the
 * deletion is this server's only, and names the servers this one issued links to, in the wording the portal and the apps copy. An
 * administrator deleting someone else's account sees the scope sentence only. An island's page does not change.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../auth/test/softPasskey.js';
import { portalPersonFields } from '../../auth/test/portalPerson.js';
import { orgMutations } from '../../auth/api/graphql/schema/resolvers.mutation.org.js';
import { openActProof, proveAct } from '../../auth/api/actConfirmationCeremony.js';
import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { setRegistryClientForTests } from '../lib/registryClient.js';
import { fillFedSlots } from '../fill.js';
import { joinRegistry } from './joinRegistry.js';
import { account, HERE, linkTarget } from './registryAccountFixture.js';

const RP = 'localhost', ORIGIN = 'http://localhost:4000';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const realFetch = globalThis.fetch;
type Summary = { note: string | null; details: Array<[string, string]> };

const person = (userId: string, roles: string[] = []): AuthRequest => ({ db, userId, roles, ...portalPersonFields(userId) } as unknown as AuthRequest);
async function summaryOf(stage: Promise<unknown>, key: SoftPasskey): Promise<Summary> {
  const e = await stage.then(() => { throw new Error('expected staging'); }, (err) => err as { extensions: { requestId: string } });
  const requestId = e.extensions.requestId;
  const open = await openActProof(db, { requestId, browserNonceHash: hash('nonce') });
  const out = await proveAct(db, { requestId, ceremonyId: open.ceremonyId, browserNonceHash: hash('nonce'), credentialId: key.credentialId,
    assertion: key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(open.challenge, 'base64url'), origin: ORIGIN, rpId: RP }) });
  return (out as unknown as { summary: Summary }).summary;
}

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db);
  fillFedSlots();
  const fake = await joinRegistry();
  globalThis.fetch = fake.fetch;
  setRegistryClientForTests(null);
  await fake.addServer({ id: 'b', url: 'https://b.example.test' });
  await fake.addServer({ id: 'c', url: 'https://c.example.test' });
  await fake.addServer({ id: 'd', url: 'https://d.example.test' });
  await refreshDirectory(db);
});
afterEach(() => { globalThis.fetch = realFetch; setRegistryClientForTests(null); vi.unstubAllEnvs(); fillFedSlots(); });

async function self(handle: string, { identity = 7, links = ['b', 'c'] } = {}) {
  const a = await account(handle, { identity: identity === 0 ? null : identity, holder: identity === 0 ? null : HERE });
  await db.user.update({ where: { id: a.id }, data: { registrySuspendedAt: null, email: `${generateId()}@s11.test` } });
  for (const id of links) await linkTarget(a.id, id);
  const key = softPasskey();
  await insertSoftPasskey(db, a.id, key, { rpId: RP });
  return { ...a, key };
}

describe('#8936 the confirmation page on a registry server', () => {
  it("one's own account: the scope, the name, and the servers a link was issued to, and no other", async () => {
    const ana = await self('s11p-ana');
    const s = await summaryOf(orgMutations.deleteUser(undefined, {}, person(ana.id)), ana.key);
    expect(s.note).toBe('You will be signed out everywhere, and your API keys will stop working. ' +
      'This deletes your account on this server only. Accounts on other Amalit servers are not affected. ' +
      'Nobody else gets your name on this server. ' +
      'If you have an account on any of these servers, sign in there to delete it too.');
    expect(s.details).toEqual([['You asked for a link from here to', 'https://b.example.test, https://c.example.test']]);
  });

  it('a list longer than 20 names the first 20 and counts the rest: "and N more" (#10119)', async () => {
    const ids = Array.from({ length: 23 }, (_, i) => `gone-${String(i).padStart(2, '0')}`);
    const bo = await self('s11p-cap', { links: ids });
    const s = await summaryOf(orgMutations.deleteUser(undefined, {}, person(bo.id)), bo.key);
    expect(s.details).toEqual([['You asked for a link from here to', `${ids.slice(0, 20).join(', ')}, and 3 more`]]);
  });

  it('a server that left the directory is named by its id', async () => {
    const bo = await self('s11p-bo', { links: ['b', 'gone-server'] });
    const s = await summaryOf(orgMutations.deleteUser(undefined, {}, person(bo.id)), bo.key);
    expect(s.details).toEqual([['You asked for a link from here to', 'https://b.example.test, gone-server']]);
  });

  it('an account with no link shows the this-server-only sentence and no list', async () => {
    const cy = await self('s11p-cy', { links: [] });
    const s = await summaryOf(orgMutations.deleteUser(undefined, {}, person(cy.id)), cy.key);
    expect(s.note).toContain('This deletes your account on this server only.');
    expect(s.note).not.toContain('sign in there');
    expect(s.details).toEqual([]);
  });

  it('an account with no identity id says the same: the name stays released here whether or not there is a receipt', async () => {
    const di = await self('s11p-di', { identity: 0, links: [] });
    const s = await summaryOf(orgMutations.deleteUser(undefined, {}, person(di.id)), di.key);
    expect(s.note).toContain('Nobody else gets your name on this server.');
    expect(s.note).not.toContain('not given to anyone');
  });

  it('an administrator deleting another person sees the scope sentence only: no list of the person\'s servers', async () => {
    const ed = await self('s11p-ed');
    const adm = await self('s11p-adm', { identity: 8, links: [] });
    await db.user.update({ where: { id: adm.id }, data: { roles: ['ADMIN'] } });
    const s = await summaryOf(orgMutations.deleteUser(undefined, { userRef: ed.id, reason: 'spam' }, person(adm.id, ['ADMIN'])), adm.key);
    expect(s.note).toBe('This deletes the account on this server only.');
    expect(s.details).toEqual([['Reason', 'spam']]);
    expect(JSON.stringify(s)).not.toContain('example.test');
  });
});

describe('#8936 an island', () => {
  it('the page is as before: the session note only, no list', async () => {
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) vi.stubEnv(name, '');
    const fa = await self('s11p-fa', { identity: 0, links: [] });
    const s = await summaryOf(orgMutations.deleteUser(undefined, {}, person(fa.id)), fa.key);
    expect(s.note).toBe('You will be signed out everywhere, and your API keys will stop working.');
    expect(s.details).toEqual([]);
  });
});
