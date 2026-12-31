/**
 * hadron-server#6413 (cor:dmo:060:15, cor:acl:010:02, cor:acl:020:01; settled reading
 * https://github.com/amalitlab/hadron-server/issues/6413#issuecomment-7685837766):
 * the owner calling as themselves (a sign-in or a user key; no bound session, impersonation, run or App key)
 * switches the public link of an asset in their own `personal` or `private` memory made in App A ON and OFF
 * while App B is selected, over MCP `amalit_set_asset_public_link` and GraphQL `setAssetPublicLink` alike.
 * The asset named in the call is an explicit reference to its memory, so the selected App no longer folds the
 * owner out. Every other caller keeps today's answer: another user, an impersonation, a bound or refused worker
 * session on App B, an App key (with or without a user) and a run. Each refusal changes neither the flag nor
 * the audit.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/memoryOnly/resolvers.js';
import { createTestableMcpServer } from '../../../composition/memoryOnly/testable.js';
import { mintUserApiKey, type AuthContext } from '../../auth/middleware/auth.js';
import { runAuthContext } from '../../auth/lib/auth/runPrincipal.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<{ publicLinkEnabled: boolean }>>;

let org: { id: string; urn: string };
let owner: { id: string };
let other: { id: string };
let appA: { id: string };
let appB: { id: string };
let ownerKeyId: string;

beforeEach(async () => {
  await cleanDb(db);
  process.env.ASSET_PUBLIC_HOTLINK_ENABLED = 'true';
  process.env.BASE_URL = 'https://hadron.example';
  org = await db.organization.create({ data: { id: generateId(), name: 'org-6413', urn: 'org-6413.example' } });
  owner = await db.user.create({ data: { githubId: 641301, githubUsername: 'owner-6413', roles: ['READER'] } });
  other = await db.user.create({ data: { githubId: 641302, githubUsername: 'other-6413', roles: ['READER'] } });
  for (const u of [owner, other]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'ADMIN' } });
  appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App A', urn: 'org-6413.example:app-a' } });
  appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App B', urn: 'org-6413.example:app-b' } });
  for (const app of [appA, appB]) {
    for (const u of [owner, other]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'owner' } });
  }
  ownerKeyId = (await mintUserApiKey(db, { userId: owner.id, createdBy: owner.id, label: 'owner key 6413', issuedVia: 'portal' })).userApiKey.id;
});

/** One CLEAN asset in the owner's `cls` memory made in App A, its link starting at `on`. */
async function ownedAsset(cls: 'personal' | 'private', on: boolean): Promise<string> {
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${cls}-agent-${generateId().slice(-6).toLowerCase()}`, name: `${cls} agent` } });
  const mem = await db.memory.create({ data: {
    id: generateId(), class: cls, organizationId: org.id, userId: owner.id, appId: appA.id, userMemoryOfAgentId: agent.id,
    urn: `${org.urn}:${cls}-${generateId().slice(-6).toLowerCase()}`, name: cls,
  } });
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date() } });
  const id = generateId();
  await db.asset.create({ data: { id, memoryId: mem.id, filename: 'f.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: `k-${id}`, scanStatus: 'CLEAN', publicLinkEnabled: on } });
  return id;
}

const flagOf = async (id: string) => (await db.asset.findUniqueOrThrow({ where: { id } })).publicLinkEnabled;
const auditCount = (id: string) => db.assetPublicLinkAudit.count({ where: { assetId: id } });

/** The two ways the owner calls as themselves, with App B selected. */
const OWNER_CREDENTIALS = {
  'sign-in': (): AuthContext => ({ workerCredential: null, userId: owner.id, appId: appB.id, signInCredential: true, roles: ['READER'], clientId: `user:${owner.id}` }),
  'user key': (): AuthContext => ({ workerCredential: null, userId: owner.id, appId: appB.id, apiKeyId: ownerKeyId, roles: ['READER'], clientId: `user:${owner.id}` }),
} as const;

const viaMcp = (auth: AuthContext, asset: string, enabled: boolean) =>
  createTestableMcpServer(auth).callToolText('amalit_set_asset_public_link', { asset, enabled });
const viaGraphql = (auth: AuthContext, assetRef: string, enabled: boolean) =>
  M.setAssetPublicLink({}, { assetRef, enabled }, { db, ...auth } as Context);

describe.each(['personal', 'private'] as const)('#6413: the owner\'s %s asset in App A, App B selected', (cls) => {
  describe.each(Object.keys(OWNER_CREDENTIALS) as Array<keyof typeof OWNER_CREDENTIALS>)('the owner by %s', (cred) => {
    it('MCP: switches the link ON, then OFF', async () => {
      const id = await ownedAsset(cls, false);
      const on = await viaMcp(OWNER_CREDENTIALS[cred](), id, true);
      expect(on).toContain('public link ON');
      expect(await flagOf(id)).toBe(true);
      const off = await viaMcp(OWNER_CREDENTIALS[cred](), id, false);
      expect(off).toContain('public link OFF');
      expect(await flagOf(id)).toBe(false);
      expect(await auditCount(id)).toBe(2);
    });

    it('MCP: switches an ON link OFF (the safety edge)', async () => {
      const id = await ownedAsset(cls, true);
      expect(await viaMcp(OWNER_CREDENTIALS[cred](), id, false)).toContain('public link OFF');
      expect(await flagOf(id)).toBe(false);
      expect(await auditCount(id)).toBe(1);
    });

    it('GraphQL: switches the link ON, then OFF', async () => {
      const id = await ownedAsset(cls, false);
      expect((await viaGraphql(OWNER_CREDENTIALS[cred](), id, true)).publicLinkEnabled).toBe(true);
      expect(await flagOf(id)).toBe(true);
      expect((await viaGraphql(OWNER_CREDENTIALS[cred](), id, false)).publicLinkEnabled).toBe(false);
      expect(await flagOf(id)).toBe(false);
      expect(await auditCount(id)).toBe(2);
    });
  });

  // Every other caller keeps today's answer. Each starts from the state its switch would change, so a pass would show.
  const STILL_REFUSED: Array<[string, () => AuthContext]> = [
    ['another user (sign-in)', () => ({ workerCredential: null, userId: other.id, appId: appB.id, signInCredential: true, roles: ['READER'], clientId: `user:${other.id}` })],
    ['an impersonation of the owner', () => ({ ...OWNER_CREDENTIALS['sign-in'](), impersonation: { sessionId: generateId(), actorUserId: other.id, orgId: org.id, expiresAt: new Date(Date.now() + 3_600_000) } })],
    ['a bound worker session on App B', () => ({ ...OWNER_CREDENTIALS['user key'](), sessionId: generateId() })],
    ['a per-request bound session on App B', () => ({ ...OWNER_CREDENTIALS['user key'](), requestSession: { sessionId: generateId(), refused: false } })],
    ['a refused session binding on App B', () => ({ ...OWNER_CREDENTIALS['user key'](), sessionBindingRefused: true })],
    ['a pure App key of App B', () => ({ workerCredential: null, appId: appB.id, appKeyId: generateId(), roles: [], clientId: `app:${appB.id}` })],
    ['an App key of App B carrying the owner', () => ({ workerCredential: null, userId: owner.id, appId: appB.id, appKeyId: generateId(), roles: [], clientId: `app:${appB.id}` })],
    ['a run of App B for the owner', () => runAuthContext({ id: generateId(), appId: appB.id, userId: owner.id, organizationId: org.id })],
  ];

  describe.each(STILL_REFUSED)('still refused: %s', (_label, auth) => {
    it.each([true, false])('MCP enabled=%s leaves the flag and the audit unchanged', async (enabled) => {
      const id = await ownedAsset(cls, !enabled);
      const text = await viaMcp(auth(), id, enabled);
      expect(text).not.toMatch(/public link (ON|OFF)/);
      expect(await flagOf(id)).toBe(!enabled);
      expect(await auditCount(id)).toBe(0);
    });

    it.each([true, false])('GraphQL enabled=%s is refused and changes nothing', async (enabled) => {
      const id = await ownedAsset(cls, !enabled);
      await expect(viaGraphql(auth(), id, enabled)).rejects.toBeDefined();
      expect(await flagOf(id)).toBe(!enabled);
      expect(await auditCount(id)).toBe(0);
    });
  });

  it('controls: the owner with App A or with no App selected switches it, as today', async () => {
    for (const appId of [appA.id, undefined]) {
      const id = await ownedAsset(cls, false);
      expect(await viaMcp({ ...OWNER_CREDENTIALS['user key'](), appId }, id, true)).toContain('public link ON');
      expect((await viaGraphql({ ...OWNER_CREDENTIALS['sign-in'](), appId }, id, false)).publicLinkEnabled).toBe(false);
      expect(await auditCount(id)).toBe(2);
    }
  });
});

// #6661: as built, not ruled (cor:dmo:060:15). Its Proposed clause says the switch may be set in an encrypted memory
// and has no effect there; the server refuses it instead. If that clause is confirmed, this pin has to change.
// An encrypted memory gets no admission, so the code rests on the owner's explicit-reference read alone.
it('#6661: the owner\'s asset in an encrypted private memory is PERMISSION_DENIED with another App selected too', async () => {
  const id = await ownedAsset('private', false);
  const { memoryId } = await db.asset.findUniqueOrThrow({ where: { id } });
  await db.memory.update({ where: { id: memoryId! }, data: { isEncrypted: true } });
  for (const appId of [appA.id, appB.id]) {
    await expect(viaGraphql({ ...OWNER_CREDENTIALS['sign-in'](), appId }, id, true))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  }
  expect(await flagOf(id)).toBe(false);
  expect(await auditCount(id)).toBe(0);
});
