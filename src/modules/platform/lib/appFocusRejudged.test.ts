/**
 * hadron-internal#275: `rejudgeAppFocus`, the per-call judgment of a connection's App in focus. The end-to-end pins over
 * a real connection are `src/composition/test/mcpSessionPerCallAccess.test.ts`; these hold the rule's edges.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { rejudgeAppFocus } from './mcpSessionState.js';

let org: { id: string };
let app: { id: string };
let user: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().slice(-8);
  org = await db.organization.create({ data: { id: generateId(), name: `af-${s}`, urn: `af-${s}.example` } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'AF', urn: `af-${s}.example:af` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 27_510, githubUsername: `af-${s}`, roles: ['READER'] } });
});

const focused = (): AuthContext => ({ userId: user.id, roles: ['READER'], appId: app.id, organizationId: org.id, workerCredential: null } as AuthContext);

describe('rejudgeAppFocus (#275)', () => {
  it('keeps the focus of a person who still takes part in the App', async () => {
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
    const auth = focused();
    expect(await rejudgeAppFocus(db, auth, {})).toBe(false);
    expect([auth.appId, auth.organizationId]).toEqual([app.id, org.id]);
  });

  it('drops a chosen focus, and the organization taken from it, once the person no longer takes part', async () => {
    const auth = focused();
    expect(await rejudgeAppFocus(db, auth, {})).toBe(true);
    expect([auth.appId, auth.organizationId]).toEqual([undefined, undefined]);
  });

  it('drops the focus on an App that was deleted or uninstalled, member or not', async () => {
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const auth = focused();
    expect(await rejudgeAppFocus(db, auth, {})).toBe(true);
    expect(auth.appId).toBeUndefined();
  });

  it('never drops the App the credential itself names, whatever the person takes part in', async () => {
    const auth = focused();
    expect(await rejudgeAppFocus(db, auth, { appId: app.id, organizationId: org.id })).toBe(false);
    expect([auth.appId, auth.organizationId]).toEqual([app.id, org.id]);
  });

  it('a chosen focus over a credential falls back to the credential, not to nothing', async () => {
    const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'AF2', urn: `${generateId().slice(-6)}.example:af2` } });
    const auth = { ...focused(), appId: other.id } as AuthContext;
    expect(await rejudgeAppFocus(db, auth, { appId: app.id, organizationId: org.id })).toBe(true);
    expect([auth.appId, auth.organizationId]).toEqual([app.id, org.id]);
  });

  it('asks nothing of a principal with no person (an App key) or no focus', async () => {
    const key = { roles: [], appId: app.id, organizationId: org.id, workerCredential: null } as unknown as AuthContext;
    expect(await rejudgeAppFocus(db, key, {})).toBe(false);
    expect(key.appId).toBe(app.id);
    const none = { userId: user.id, roles: ['READER'], workerCredential: null } as AuthContext;
    expect(await rejudgeAppFocus(db, none, {})).toBe(false);
  });
});

describe('rejudgeAppFocus, an organization set apart from the App', () => {
  // The reset writes the credential's organization over auth.organizationId and touches nothing else. The organization
  // a person chooses is not kept there (it is the connection's `activeOrgId` and its stored row); the end-to-end pin
  // that the choice survives the drop is src/composition/test/mcpSessionFocusDropLiveReaders.test.ts.
  it('drops the focus and resets auth.organizationId to the credential\'s, whatever it held, and changes nothing else', async () => {
    const mkOrg = (t: string) => db.organization.create({ data: { id: generateId(), name: `af-${t}-${generateId().slice(-6)}`, urn: `af-${t}-${generateId().slice(-6)}.example` } });
    const apart = await mkOrg('apart');
    const credentialOrg = await mkOrg('cred');
    // A credential with no organization, and one whose organization differs from both the App's and the one set apart.
    for (const credential of [{}, { organizationId: credentialOrg.id }]) {
      const auth = { ...focused(), organizationId: apart.id, impersonation: undefined, oauthClientId: 'c1' } as AuthContext;
      const untouched = structuredClone(auth);
      expect(await rejudgeAppFocus(db, auth, credential)).toBe(true);
      expect(auth).toEqual({ ...untouched, appId: undefined, organizationId: credential.organizationId });
    }
  });

  it('a held focus keeps an organization set apart from it as it is', async () => {
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
    const auth = { ...focused(), organizationId: generateId() } as AuthContext;
    const untouched = structuredClone(auth);
    expect(await rejudgeAppFocus(db, auth, {})).toBe(false);
    expect(auth).toEqual(untouched);
  });
});

describe('rejudgeAppFocus (#275), the App row gone', () => {
  it('a focus on an App id with no row is dropped', async () => {
    const auth = { ...focused(), appId: generateId() } as AuthContext;
    expect(await rejudgeAppFocus(db, auth, {})).toBe(true);
    expect(auth.appId).toBeUndefined();
  });
});
