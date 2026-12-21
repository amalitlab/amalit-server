/**
 * #7378: a platform ADMIN may revoke a key SCOPE on a user-owned App, as they may revoke the whole key
 * (hrn:node:hadronmemory.com:specs:cor:dmo:050:12, "They may still revoke a grant or a key scope"). Only revoking
 * opens. Lee owns App L; Pat is a platform ADMIN with no member row; Kim is a stranger.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { RUN_CLIENT_PREFIX } from '../../modules/auth/lib/auth/runPrincipal.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const SCOPE = 'attention:deliver';

type Row = { id: string };
let lee: Row, pat: Row, kim: Row, app: Row, key: Row;

const as = (u: Row, roles: string[] = ['READER'], over: Partial<Context> = {}): Context => ({ db, userId: u.id, roles, ...over }) as Context;
const asPat = (over: Partial<Context> = {}) => as(pat, ['ADMIN'], over);

async function appKey(): Promise<Row> {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4) }, select: { id: true } });
}
const live = () => db.appKeyScope.count({ where: { appKeyId: key.id, revokedAt: null } });
const revoke = (ctx: Context, id = key.id, scope = SCOPE) => M.revokeAppKeyScope({}, { id, scope }, ctx);

/** The refusal's code; a pass, or a programming error, fails the test. */
async function refusal(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code) return String(e.extensions.code);
    throw e;
  }
  throw new Error('expected a refusal, but the call passed');
}

beforeEach(async () => {
  await cleanDb(db);
  const user = (handle: string, roles: string[]) => db.user.create({ data: { handle, roles: roles as never }, select: { id: true } });
  lee = await user('lee7378', ['READER']);
  pat = await user('pat7378', ['ADMIN']);
  kim = await user('kim7378', ['READER']);
  app = await db.app.create({ data: { ownerUserId: lee.id, name: 'L', urn: 'lee7378:l' }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: lee.id, role: 'owner' } });
  key = await appKey();
  await db.appKeyScope.create({ data: { id: generateId(), appKeyId: key.id, scope: SCOPE, grantedByUserId: lee.id } });
});
afterAll(async () => { await cleanDb(db); });

describe("#7378 a platform admin and the scopes of a key on a person's App", () => {
  it('revokes a scope, recorded as theirs', async () => {
    await revoke(asPat());
    expect(await db.appKeyScope.findFirst({ where: { appKeyId: key.id } })).toMatchObject({ revokedByUserId: pat.id, revokedAt: expect.any(Date) });
  });

  it('revoking it again changes nothing, and keeps the first record', async () => {
    await revoke(asPat());
    const first = await db.appKeyScope.findFirstOrThrow({ where: { appKeyId: key.id } });
    await revoke(asPat());
    expect(await db.appKeyScope.findMany({ where: { appKeyId: key.id } })).toEqual([first]);
  });

  it("revokes on an organization's App too, without being in the organization", async () => {
    const org = await db.organization.create({ data: { name: 'O', urn: 'o7378.example' }, select: { id: true } });
    await db.app.update({ where: { id: app.id }, data: { ownerUserId: null, organizationId: org.id } });
    await revoke(asPat());
    expect(await live()).toBe(0);
  });

  it('also as a platform OWNER', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['OWNER'] as never } });
    await revoke(as(pat, ['OWNER']));
    expect(await live()).toBe(0);
  });

  it('may still not grant one', async () => {
    expect(await refusal(M.grantAppKeyScope({}, { id: key.id, scope: 'grant:read' }, asPat()))).toBe('APP_KEY_NOT_FOUND');
    expect(await db.appKeyScope.count({ where: { appKeyId: key.id } })).toBe(1);
  });

  it('is not admitted under impersonation, as an App key or as a run', async () => {
    const impersonation = { orgId: 'o', actorUserId: kim.id, sessionId: 's' } as never;
    expect(await refusal(revoke(asPat({ impersonation })))).toBe('APP_KEY_NOT_FOUND');
    expect(await refusal(revoke(asPat({ appKeyId: key.id, appId: app.id })))).toBe('APP_KEY_NOT_FOUND');
    // Before any input is judged, so an App key learns nothing from it either.
    expect(await refusal(revoke(asPat({ appKeyId: key.id, appId: app.id }), key.id, 'no:such'))).toBe('APP_KEY_NOT_FOUND');
    expect(await refusal(revoke(asPat({ clientId: `${RUN_CLIENT_PREFIX}${generateId()}` })))).toBe('APP_KEY_NOT_FOUND');
    expect(await live()).toBe(1);
  });

  it("a worker's session of theirs is refused as before", async () => {
    const other = await db.app.create({ data: { ownerUserId: pat.id, name: 'P', urn: 'pat7378:p' }, select: { id: true } });
    const agent = await db.agent.create({ data: { name: 'a', urn: 'pat7378:a', ownerUserId: pat.id }, select: { id: true } });
    await db.appAgent.create({ data: { appId: other.id, agentId: agent.id } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: other.id, agentId: agent.id, name: 'W', slug: 'w', heldByUserId: pat.id } });
    const session = await db.session.create({ data: { id: generateId(), appId: other.id, agentId: agent.id, workerId: worker.id, userId: pat.id, tool: 'vitest' } });
    expect(await refusal(revoke(asPat({ sessionId: session.id })))).toBe('FORBIDDEN');
    expect(await live()).toBe(1);
  });

  it('is judged on the live role, not the one the request carries', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['READER'] as never } });
    expect(await refusal(revoke(asPat()))).toBe('APP_KEY_NOT_FOUND');
    // Before any other refusal: a stale token learns nothing about the key or its App.
    expect(await refusal(revoke(asPat(), key.id, 'no:such'))).toBe('APP_KEY_NOT_FOUND');
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    expect(await refusal(revoke(asPat()))).toBe('APP_KEY_NOT_FOUND');
    expect(await live()).toBe(1);
  });

  it('a caller with no claim on the App gets the answer of a missing key', async () => {
    expect(await refusal(revoke(as(kim)))).toBe('APP_KEY_NOT_FOUND');
    expect(await refusal(revoke(as(kim), generateId()))).toBe('APP_KEY_NOT_FOUND');
    expect(await live()).toBe(1);
  });

  it("a caller the branch is not for takes no lock on the person's App", async () => {
    const transaction = vi.spyOn(db, '$transaction');
    try {
      expect(await refusal(revoke(as(kim)))).toBe('APP_KEY_NOT_FOUND');
      expect(await refusal(revoke(asPat({ appKeyId: key.id, appId: app.id })))).toBe('APP_KEY_NOT_FOUND');
      expect(transaction).not.toHaveBeenCalled();
      await revoke(asPat()); // the spy sees the transaction an admitted caller opens
      expect(transaction).toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
  });

  it('a deleted App answers as before', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await refusal(revoke(asPat()))).toBe('APP_KEY_NOT_FOUND');
    expect(await live()).toBe(1);
  });

  it('an uninstalled App refuses the admin as it refuses the owner', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    expect(await refusal(revoke(as(lee)))).toBe('APP_UNINSTALLED');
    expect(await refusal(revoke(asPat()))).toBe('APP_UNINSTALLED');
    expect(await live()).toBe(1);
  });

  it('gets the input and key refusals a manager gets', async () => {
    expect(await refusal(revoke(asPat(), key.id, 'no:such'))).toBe('BAD_USER_INPUT');
    await db.appKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    expect(await refusal(revoke(asPat()))).toBe('APP_KEY_NOT_FOUND');
    expect(await live()).toBe(1);
  });
});
