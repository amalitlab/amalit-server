/** #5245; cor:sec:070:02 (Proposed App-wide bound): App cap, per-requester App share, staging room check. #5293 adds the pins its review deferred. */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../shared/integrations/db/client.js';
import { Prisma } from '../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../core/api/graphql/formatError.js';
import { generateId } from '../../../../shared/lib/id.js';
import { upsertPlatformActions } from '../grants/actions.js';
import { insertSoftPasskey, softPasskey } from '../../../auth/test/softPasskey.js';
import * as appKeys from './appKeys.js';
import { currentAppSecretValue, MAX_SECRETS_PER_APP as ROOM } from './appSecrets.js';
import { completeSecretChange, openSecretProof, proveSecretChange } from './changeCeremony.js';
import { MAX_OPEN_SECRET_CHANGES_PER_APP as APP_CAP, MAX_OPEN_SECRET_CHANGES_PER_REQUESTER_PER_APP as SHARE } from './changeRequests.js';

const RP = 'localhost', ORIGIN = 'http://localhost:4000';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
let appId: string, secretId: string, secret2Id: string;
let manager: Context, member: Context, other: Context, fillers: string[];
const extensions = (p: Promise<unknown>): Promise<Record<string, any>> => p.then(
  () => { throw new Error('expected staged request or refusal'); },
  e => e.extensions,
);
const update = (ctx: Context, ref = secretId) => extensions(resolvers.Mutation.updateSecret({}, { ref, value: 'v' }, ctx));
const create = (ctx: Context, name: string) => extensions(resolvers.Mutation.createSecret({}, {
  ownerType: 'app', ownerRef: appId, name, kind: 'generic', protected: true, value: 'c',
}, ctx));
const staged = (r: Record<string, any>) => expect(r).toMatchObject({ code: 'SECRET_PROTECTED_NEEDS_PASSKEY', requestId: expect.any(String) });
const openCount = () => db.secretChangeRequest.count({ where: { appId, state: 'open' } });
/** Direct rows (no ciphertext, no version write): distinct names, spread over `requesters`. */
async function fill(n: number, requesters: string[], opts: { expired?: boolean; prefix?: string } = {}) {
  await db.secretChangeRequest.createMany({ data: Array.from({ length: n }, (_, i) => ({
    id: generateId(), appId, secretId: null, secretName: `${opts.prefix ?? 'fill'}-${i}`,
    secretKind: 'generic', operation: 'STORE', requesterId: requesters[i % requesters.length], state: 'open', snapshot: 'absent',
    metadata: {} as never, writeVersion: false, expiresAt: opts.expired ? new Date(0) : new Date(Date.now() + 3_600_000),
  })) });
}
async function fillSecrets(n: number) {
  await db.secret.createMany({ data: Array.from({ length: n }, (_, i) => ({
    id: generateId(), ownerType: 'app', ownerId: appId, name: `bulk-${i}`, kind: 'generic', metadata: {} as never,
  })) });
}
const createPlain = (ctx: Context, name: string): Promise<{ id: string }> => resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name, kind: 'generic', value: 'x' }, ctx);
const appSecretCount = () => db.secret.count({ where: { ownerType: 'app', ownerId: appId } });

/** Park the first writer that reaches the App key, with every lock it took before that still held. Later ones pass through. */
function parkFirstWriter() {
  let entered!: () => void, release!: () => void;
  const parked = new Promise<void>(r => { entered = r; });
  const gate = new Promise<void>(r => { release = r; });
  const original = appKeys.ensureAppKey;
  let first = true;
  vi.spyOn(appKeys, 'ensureAppKey').mockImplementation(async (...args) => {
    if (first) { first = false; entered(); await gate; }
    return original(...args);
  });
  /** Wait until `writer` is parked. One that settles first (a refusal, an error) fails the test at once instead of hanging it. */
  const parkedBy = (writer: Promise<unknown>) => Promise.race([parked, writer.then(
    r => { throw new Error(`the first writer finished before it reached the App key: ${JSON.stringify(r)}`); },
  )]);
  return { parkedBy, release };
}
/** This App's two staging locks as pg_locks shows them: the App-wide one is the two-int form (objsubid 2), the app-count one a single bigint (1). */
const lockId = {
  appWide: () => Prisma.sql`l.classid::bigint=(hashtext('hadron:secret-change-app')::bigint & 4294967295)
    AND l.objid::bigint=(hashtext(${appId})::bigint & 4294967295) AND l.objsubid=2`,
  appCount: () => Prisma.sql`l.classid::bigint=((hashtext(${`hadron:secret-app-count:${appId}`})::bigint >> 32) & 4294967295)
    AND l.objid::bigint=(hashtext(${`hadron:secret-app-count:${appId}`})::bigint & 4294967295) AND l.objsubid=1`,
};
/**
 * Poll (200 tries, 10 ms apart) until a backend of this database waits on that lock; false when none ever does. The lock
 * key holds this test's fresh App id, so the only backends that can wait on it are the ones this test started.
 */
async function someoneWaitsOn(lock: keyof typeof lockId): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
      WHERE a.datname=current_database() AND l.locktype='advisory' AND NOT l.granted AND ${lockId[lock]()}`;
    if (Number(n) > 0) return true;
    await new Promise(r => setTimeout(r, 10));
  }
  return false;
}

/** The requester's real passkey ceremony, in its two steps: prove, then complete. */
const passkey = softPasskey();
const assertion = (challenge: string) => passkey.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP });
async function prove(requestId: string) {
  const browserNonceHash = sha256('browser-nonce-5293');
  const open = await openSecretProof(db, { requestId, browserNonceHash });
  const proof = await proveSecretChange(db, { requestId, ceremonyId: open.ceremonyId, browserNonceHash, credentialId: passkey.credentialId, assertion: assertion(open.challenge) });
  if (proof.outcome !== 'change') throw new Error(`expected an open request, got ${proof.state}`);
  return proof;
}
const complete = (requestId: string, proof: Awaited<ReturnType<typeof prove>>) => completeSecretChange(db, {
  requestId, ceremonyId: proof.ceremonyId, browserNonceHash: sha256(proof.nonce), credentialId: passkey.credentialId, assertion: assertion(proof.challenge),
});

beforeEach(async () => {
  vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32));
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db);
  await upsertPlatformActions(db);
  const users = await Promise.all(Array.from({ length: 8 }, () => db.user.create({ data: { email: `${generateId()}@app-cap.test` } })));
  [manager, member, other] = users.slice(0, 3).map(u => ({ workerCredential: null, db, userId: u.id, roles: [] }));
  fillers = users.slice(3).map(u => u.id);
  appId = (await db.app.create({ data: { ownerUserId: manager.userId!, name: 'app cap', urn: `${generateId().toLowerCase()}:appcap` } })).id;
  await db.appMember.createMany({ data: users.slice(1, 3).map(u => ({ appId, userId: u.id, role: 'reader' })) });
  const mk = async (name: string) => {
    const s = await resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name, kind: 'generic', value: 'o' }, manager);
    await db.secret.update({ where: { id: s.id }, data: { protected: true } });
    return s.id as string;
  };
  secretId = await mk('bounded'); secret2Id = await mk('bounded-two');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#5245 App-wide cap', () => {
  it('P1/P2: at the cap every operation is refused for a fresh requester and name, and nothing is staged', async () => {
    await fill(APP_CAP, fillers); // spread over five fillers, every name distinct
    expect(await openCount()).toBe(APP_CAP);
    const refusals = [
      await update(other),
      await create(other, 'brand-new'),
      await extensions(resolvers.Mutation.deleteSecret({}, { ref: secretId }, manager)),
      await extensions(resolvers.Mutation.setSecretProtected({}, { ref: secretId, protected: false }, manager)),
    ];
    for (const r of refusals) expect(r).toEqual({ code: 'SECRET_CHANGE_APP_LIMIT' });
    expect(await openCount()).toBe(APP_CAP);
  });

  it('admits at cap minus one, then refuses (control for the count)', async () => {
    await fill(APP_CAP - 1, fillers);
    staged(await update(other));
    expect(await update(other, secret2Id)).toEqual({ code: 'SECRET_CHANGE_APP_LIMIT' });
  });

  it('P3: an expired open row does not count', async () => {
    await fill(APP_CAP - 1, fillers);
    await fill(1, fillers, { expired: true, prefix: 'old' });
    staged(await update(other));
    expect(await openCount()).toBe(APP_CAP + 1); // the live ones + 1 expired-uncleared + the new one
  });

  it('P6: a worker or a surface-off person at the cap still gets the passkey refusal with no requestId', async () => {
    await fill(APP_CAP, fillers);
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    const r = await update(other);
    expect(r.code).toBe('SECRET_PROTECTED_NEEDS_PASSKEY');
    expect(r).not.toHaveProperty('requestId');
  });

  it('P7: on the wire the refusal carries only its code', async () => {
    await fill(APP_CAP, fillers);
    const api = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
    try {
      await api.start();
      const res = await api.executeOperation({ query: 'mutation($ref:ID!){updateSecret(ref:$ref,value:"w"){id}}', variables: { ref: secretId } }, { contextValue: other });
      if (res.body.kind !== 'single') throw new Error('single response required');
      const ext = res.body.singleResult.errors![0].extensions as Record<string, unknown>;
      expect(ext.code).toBe('SECRET_CHANGE_APP_LIMIT');
      for (const k of ['requestId', 'count', 'requester', 'name', 'ceremonyUrl']) expect(ext).not.toHaveProperty(k);
    } finally { await api.stop(); }
  });

  it('P5: concurrent stages of different secrets at cap minus one admit exactly one', async () => {
    await fill(APP_CAP - 1, fillers);
    const { parkedBy, release } = parkFirstWriter();
    let a: Promise<Record<string, any>> | undefined, b: Promise<Record<string, any>> | undefined;
    try {
      a = update(member, secretId);
      await parkedBy(a);
      b = update(other, secret2Id);
      expect(await someoneWaitsOn('appWide'), 'the second stage waits on the App-wide lock before counting').toBe(true);
      release();
      staged(await a);
      expect(await b).toEqual({ code: 'SECRET_CHANGE_APP_LIMIT' });
      expect(await openCount()).toBe(APP_CAP);
    } finally {
      release();
      await Promise.allSettled([a, b].filter(Boolean) as Promise<unknown>[]);
    }
  }, 20_000);
});

describe('#5245 R2 per-requester App share', () => {
  it('P8: a requester at the share is refused under a new name; another is admitted; expired rows do not count', async () => {
    await fill(SHARE - 1, [member.userId!]);
    await fill(1, [member.userId!], { expired: true, prefix: 'old' });
    staged(await create(member, 'share-ok')); // one below the share + 1 expired: admitted, now at the share
    expect(await create(member, 'share-over')).toEqual({ code: 'SECRET_CHANGE_REQUESTER_LIMIT' });
    staged(await create(other, 'share-other'));
    expect(await db.secretChangeRequest.count({ where: { appId, requesterId: member.userId!, state: 'open' } })).toBe(SHARE + 1);
  });
});

describe('#5245 staging room check', () => {
  it('P4: a protected create in an App at its secret limit is refused like an unprotected one; nothing staged', async () => {
    await fillSecrets(ROOM - 2); // bounded + bounded-two + bulk = ROOM
    const unprotected = await extensions(resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'plain', kind: 'generic', value: 'x' }, manager));
    expect(unprotected.code).toBe('SECRET_LIMIT_REACHED');
    expect(await create(manager, 'one-more')).toEqual(unprotected);
    expect(await db.secretChangeRequest.count({ where: { appId } })).toBe(0);
  });

  it('P9: an open protected create counts toward the room; an expired one does not', async () => {
    await fillSecrets(ROOM - 3); // one slot left
    await fill(1, fillers, { prefix: 'open-create' }); // an open protected create: no secret row yet
    expect(await create(member, 'slot-two')).toMatchObject({ code: 'SECRET_LIMIT_REACHED' });
    expect(await db.secretChangeRequest.count({ where: { appId } })).toBe(1);
  });

  it('P9b: with that create expired the room is free', async () => {
    await fillSecrets(ROOM - 3);
    await fill(1, fillers, { prefix: 'old-create', expired: true });
    staged(await create(member, 'slot-two'));
  });

  it('P9c: a staged create completes into the last slot: its own request does not count against it', async () => {
    await insertSoftPasskey(db, manager.userId!, passkey, { rpId: RP });
    await fillSecrets(ROOM - 3); // one slot left
    const stage = await create(manager, 'completes');
    staged(stage);
    const requestId: string = stage.requestId;
    expect(await create(member, 'next'), 'for staging, the open create already takes the last slot').toMatchObject({ code: 'SECRET_LIMIT_REACHED' });
    await complete(requestId, await prove(requestId));
    const made = await db.secret.findUniqueOrThrow({ where: { ownerType_ownerId_name: { ownerType: 'app', ownerId: appId, name: 'completes' } } });
    expect(made.protected).toBe(true);
    expect(await currentAppSecretValue(db as never, { id: made.id, ownerId: appId })).toBe('c');
    expect(await appSecretCount()).toBe(ROOM);
    expect((await db.secretChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).state).toBe('completed');
  });

  it('P9d: completion judges the room again: a slot taken after the proof refuses it and creates nothing', async () => {
    await insertSoftPasskey(db, manager.userId!, passkey, { rpId: RP });
    await fillSecrets(ROOM - 3); // one slot left
    const stage = await create(manager, 'too-late');
    staged(stage);
    const requestId: string = stage.requestId;
    const proof = await prove(requestId);
    const winner = await createPlain(manager, 'took-the-slot');
    expect(await appSecretCount(), 'the plain create took the last slot').toBe(ROOM);
    expect(await extensions(complete(requestId, proof))).toMatchObject({ code: 'SECRET_LIMIT_REACHED' });
    expect(await appSecretCount()).toBe(ROOM);
    expect(await db.secret.count({ where: { ownerType: 'app', ownerId: appId, name: 'too-late' } })).toBe(0);
    expect(await currentAppSecretValue(db as never, { id: winner.id, ownerId: appId }), 'the secret that took the slot is untouched').toBe('x');
    expect((await db.secretChangeRequest.findUniqueOrThrow({ where: { id: requestId } })).state, 'the request stays open').toBe('open');
  });

  it('P11: only a protected create is room-checked: in a full App an update, a protection change and a delete still stage', async () => {
    await fillSecrets(ROOM - 2); // bounded + bounded-two + bulk = ROOM
    expect(await create(manager, 'one-more')).toMatchObject({ code: 'SECRET_LIMIT_REACHED' }); // control: the room is gone
    staged(await update(member));
    staged(await extensions(resolvers.Mutation.setSecretProtected({}, { ref: secretId, protected: false }, manager)));
    staged(await extensions(resolvers.Mutation.deleteSecret({}, { ref: secret2Id }, manager)));
    expect(await openCount()).toBe(3);
  });

  it('P12: a surface-off person in a full App gets the passkey refusal for a protected create, not the room', async () => {
    await fillSecrets(ROOM - 2);
    expect(await create(manager, 'one-more')).toMatchObject({ code: 'SECRET_LIMIT_REACHED' }); // control: with the surface on, the room refuses
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    expect(await create(manager, 'one-more')).toEqual({ code: 'SECRET_PROTECTED_NEEDS_PASSKEY' });
    expect(await openCount()).toBe(0);
  });

  it('P10: concurrent protected creates at the edge of the room admit exactly one', async () => {
    await fillSecrets(ROOM - 3);
    const { parkedBy, release } = parkFirstWriter();
    let a: Promise<Record<string, any>> | undefined, b: Promise<Record<string, any>> | undefined;
    try {
      a = create(member, 'edge-a');
      await parkedBy(a);
      b = create(other, 'edge-b');
      expect(await someoneWaitsOn('appWide'), 'the second create waits on the App-wide lock before judging the room').toBe(true);
      release();
      staged(await a);
      expect(await b).toMatchObject({ code: 'SECRET_LIMIT_REACHED' });
      expect(await db.secretChangeRequest.count({ where: { appId, state: 'open' } })).toBe(1);
    } finally {
      release();
      await Promise.allSettled([a, b].filter(Boolean) as Promise<unknown>[]);
    }
  }, 20_000);

  it('P13: staging waits for an unprotected create that holds the last slot, then refuses', async () => {
    await fillSecrets(ROOM - 3); // one slot left
    const { parkedBy, release } = parkFirstWriter();
    let a: Promise<unknown> | undefined, b: Promise<Record<string, any>> | undefined;
    try {
      a = createPlain(manager, 'plain-last'); // past its room check, its secret not committed: it holds the app-count lock
      await parkedBy(a);
      b = create(member, 'late-stage');
      expect(await someoneWaitsOn('appCount'), 'the stage waits on the app-count lock before counting').toBe(true);
      release();
      await a;
      expect(await b).toMatchObject({ code: 'SECRET_LIMIT_REACHED' });
      expect(await appSecretCount()).toBe(ROOM);
      expect(await openCount()).toBe(0);
    } finally {
      release();
      await Promise.allSettled([a, b].filter(Boolean) as Promise<unknown>[]);
    }
  }, 20_000);
});
