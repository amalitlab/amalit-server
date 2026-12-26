/**
 * The answer to `regenerateAppKey` (hrn:node:hadronmemory.com:specs:cor:acl:110:02, scenario S3: a mutation's answer that returns an App).
 * The key's manager gets the key. The App rides along only as its own read answers this caller: the App when `Query.app` admits the
 * caller, null when it refuses. Whoever may rotate a key keeps every control they had (person-only, manager-only); this file pins
 * only what the answer carries.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { redirectLogOutput } from '../../../../../shared/lib/log/index.js';
import { appAdmissionOf, appAsItsOwnReadAnswers } from './resolvers.helpers.app.js';

const api = new ApolloServer<Context>({ typeDefs, resolvers });
afterAll(() => api.stop());

type Person = 'orgAdmin' | 'orgReaderOwnerMember' | 'outsiderOwnerMember' | 'outsiderPlainMember' | 'userAppOwner' | 'userAppOwnerMember' | 'stranger';
let orgApp: { id: string; urn: string; organizationId: string | null; ownerUserId: string | null };
let userApp: { id: string; urn: string; organizationId: string | null; ownerUserId: string | null };
let who: Record<Person, string>;

const ctxOf = (p: Person): Context => ({ db, userId: who[p], roles: ['READER'] }) as unknown as Context;
const ask = async (query: string, c: Context): Promise<any> => {
  const { body } = await api.executeOperation({ query }, { contextValue: c });
  if (body.kind !== 'single') throw new Error('unexpected incremental response');
  return JSON.parse(JSON.stringify(body.singleResult));
};

beforeEach(async () => {
  await cleanDb(db);
  const person = async (h: string) => (await db.user.create({ data: { id: generateId(), handle: `${h}-${generateId().slice(-6)}`, roles: ['READER'] } as never })).id;
  const org = await db.organization.create({ data: { urn: `rot-${generateId().slice(-8)}`, name: 'Rot' } });
  const mk = (n: string) => person(n);
  who = {
    orgAdmin: await mk('oa'), orgReaderOwnerMember: await mk('or'), outsiderOwnerMember: await mk('oo'), outsiderPlainMember: await mk('op'),
    userAppOwner: await mk('uo'), userAppOwnerMember: await mk('um'), stranger: await mk('st'),
  };
  orgApp = await db.app.create({ data: { urn: `${org.urn}:a`, name: 'Org App', organizationId: org.id } });
  userApp = await db.app.create({ data: { urn: `own-${generateId().slice(-8)}:a`, name: 'User App', ownerUserId: who.userAppOwner } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: who.orgAdmin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: who.orgReaderOwnerMember, role: 'READER' } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: who.orgReaderOwnerMember, role: 'owner' } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: who.outsiderOwnerMember, role: 'owner' } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: who.outsiderPlainMember, role: 'member' } });
  await db.appMember.create({ data: { appId: userApp.id, userId: who.userAppOwnerMember, role: 'owner' } });
});

describe('the answer type', () => {
  const typeOf = (name: string) => ask(`{ __type(name: "${name}") { fields { name type { kind name ofType { kind name } } } } }`, ctxOf('stranger'));

  it('regenerateAppKey answers AppKeyRegenerated: rawKey, and an App that may be null', async () => {
    const m = await ask(`{ __type(name: "Mutation") { fields { name type { kind name ofType { kind name } } } } }`, ctxOf('stranger'));
    const regen = m.data.__type.fields.find((f: { name: string }) => f.name === 'regenerateAppKey');
    expect(regen.type).toEqual({ kind: 'NON_NULL', name: null, ofType: { kind: 'OBJECT', name: 'AppKeyRegenerated' } });
    const fields = (await typeOf('AppKeyRegenerated')).data.__type.fields as Array<{ name: string; type: unknown }>;
    expect(fields.map((f) => f.name).sort()).toEqual(['app', 'rawKey']);
    expect(fields.find((f) => f.name === 'app')!.type).toEqual({ kind: 'OBJECT', name: 'App', ofType: null }); // nullable
    expect(fields.find((f) => f.name === 'rawKey')!.type).toEqual({ kind: 'NON_NULL', name: null, ofType: { kind: 'SCALAR', name: 'String' } });
  });
});

describe('what the answer carries for each person who may rotate the key', () => {
  const rotates: Array<[Person, 'org' | 'user']> = [
    ['orgAdmin', 'org'], ['orgReaderOwnerMember', 'org'], ['userAppOwner', 'user'], ['userAppOwnerMember', 'user'],
  ];
  for (const [p, kind] of rotates) {
    it(`${p}: the key, and the App exactly as Query.app answers them`, async () => {
      const app = kind === 'org' ? orgApp : userApp;
      const direct = await ask(`{ app(ref: "${app.id}") { id urn name } }`, ctxOf(p));
      const answer = await ask(`mutation { regenerateAppKey(appRef: "${app.id}") { rawKey app { id urn name } } }`, ctxOf(p));
      expect(answer.errors).toBeUndefined();
      expect(answer.data.regenerateAppKey.rawKey).toMatch(/^hdr_app_[0-9a-f]{64}$/);
      expect(answer.data.regenerateAppKey.app).toEqual(direct.errors ? null : direct.data.app);
    });
  }

  // hadron-internal#125: the owner role of an org App counts only for a live member of that organization.
  it('outsiderOwnerMember: an owner-role row of a person who is not in the organization does not rotate the key', async () => {
    const before = await db.appKey.count({ where: { appId: orgApp.id, revokedAt: null } as never });
    const answer = await ask(`mutation { regenerateAppKey(appRef: "${orgApp.id}") { rawKey app { id urn name } } }`, ctxOf('outsiderOwnerMember'));
    expect(answer.errors).toBeDefined();
    expect(answer.data?.regenerateAppKey ?? null).toBeNull();
    expect(await db.appKey.count({ where: { appId: orgApp.id, revokedAt: null } as never })).toBe(before);
  });
});

describe('an App handed along by some other authority is the App its own read answers', () => {
  it('a reader gets the App; a caller the App read refuses gets null; the controls are the read gate itself', async () => {
    const asReader = ctxOf('orgAdmin');
    expect((await appAsItsOwnReadAnswers(asReader, orgApp))?.id).toBe(orgApp.id);
    expect(await appAsItsOwnReadAnswers(ctxOf('stranger'), orgApp)).toBeNull();
    expect(await appAsItsOwnReadAnswers(ctxOf('stranger'), userApp)).toBeNull();
    expect((await appAsItsOwnReadAnswers(ctxOf('userAppOwner'), userApp))?.id).toBe(userApp.id);
  });

  it('a deleted App is not answered, as Query.app does not answer it', async () => {
    await db.app.update({ where: { id: orgApp.id }, data: { deletedAt: new Date() } });
    const row = await db.app.findUniqueOrThrow({ where: { id: orgApp.id } });
    expect(await appAsItsOwnReadAnswers(ctxOf('orgAdmin'), row)).toBeNull();
  });

  it('a deleted App through Query.app on the same row is not answered either', async () => {
    await db.app.update({ where: { id: orgApp.id }, data: { deletedAt: new Date() } });
    const row = await db.app.findUniqueOrThrow({ where: { id: orgApp.id } });
    const c = ctxOf('orgAdmin');
    const viaQuery = await ask(`{ app(ref: "${orgApp.id}") { id } }`, c);
    expect(viaQuery.data?.app ?? null).toBeNull();
    expect(await appAsItsOwnReadAnswers(c, row)).toBeNull();
  });

  it('the admission is recorded as Query.app records it, for every kind of reader', async () => {
    const MQ = resolvers.Query as any;
    const readers: Array<[Person, typeof orgApp]> = [
      ['orgAdmin', orgApp], ['orgReaderOwnerMember', orgApp], ['outsiderOwnerMember', orgApp], ['outsiderPlainMember', orgApp], ['userAppOwner', userApp],
    ];
    const seen = new Set<string>();
    for (const [p, app] of readers) {
      const c = ctxOf(p);
      const row = await db.app.findUniqueOrThrow({ where: { id: app.id } });
      const viaHelper = await appAsItsOwnReadAnswers(c, row);
      const viaQuery = await MQ.app({}, { ref: app.id }, c);
      expect(viaHelper, p).not.toBeNull();
      expect(appAdmissionOf(c, viaHelper), p).toEqual(appAdmissionOf(c, viaQuery));
      seen.add(JSON.stringify(appAdmissionOf(c, viaQuery) ?? null));
    }
    expect(seen.size).toBeGreaterThan(2); // the readers really do differ (organization, member, owner-role member, none)
  });
});

describe('through the mutation: the read gate decides what the answer carries, after the rotation has committed', () => {
  // A person who may rotate is, today, always one who may read; to reach the gate's other arms end to end, the membership reads
  // made AFTER the rotation's transaction committed are refused (or fail) on a wrapper of the client. Nothing else changes.
  const afterRotation = (p: Person, mode: 'refuse' | 'fail'): Context => {
    let committed = false;
    const wrapped = new Proxy(db, {
      get(target, prop) {
        const v = (target as any)[prop];
        if (prop === '$transaction') return async (...a: unknown[]) => { const out = await v.apply(target, a); committed = true; return out; };
        if (committed && (prop === 'orgMember' || prop === 'appMember')) {
          return new Proxy({}, { get: () => async () => { if (mode === 'fail') throw new Error('read failed'); return null; } });
        }
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return { db: wrapped, userId: who[p], roles: ['READER'] } as unknown as Context;
  };
  const rotate = (c: Context) => ask(`mutation { regenerateAppKey(appRef: "${orgApp.id}") { rawKey app { id } } }`, c);
  const liveKeys = () => db.appKey.count({ where: { appId: orgApp.id, revokedAt: null } as never });

  it('a read the gate refuses: the key is answered and the App is null', async () => {
    const answer = await rotate(afterRotation('orgAdmin', 'refuse'));
    expect(answer.errors).toBeUndefined();
    expect(answer.data.regenerateAppKey.rawKey).toMatch(/^hdr_app_[0-9a-f]{64}$/);
    expect(answer.data.regenerateAppKey.app).toBeNull();
    expect(await liveKeys()).toBe(1);
  });

  it('a read that cannot be made (an error after the commit): the key is still answered, the App is null', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const undo = redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'error');
    let answer: any;
    try { answer = await rotate(afterRotation('orgAdmin', 'fail')); } finally { undo(); }
    expect(answer.errors).toBeUndefined();
    expect(answer.data.regenerateAppKey.rawKey).toMatch(/^hdr_app_[0-9a-f]{64}$/);
    expect(answer.data.regenerateAppKey.app).toBeNull();
    expect(await liveKeys()).toBe(1);
    // the error is logged, not swallowed: a line for this App, carrying the error's name, and no key text
    const logged = lines.filter((l) => l.event === 'app.read_undecided');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ level: 'error', appId: orgApp.id, err: { name: 'Error' } });
    expect(JSON.stringify(lines)).not.toContain(answer.data.regenerateAppKey.rawKey);
    expect(JSON.stringify(lines)).not.toContain('read failed'); // the message is not logged
  });

  it('the control: the same caller on the plain client is answered the App', async () => {
    const answer = await rotate(ctxOf('orgAdmin'));
    expect(answer.data.regenerateAppKey.app).toEqual({ id: orgApp.id });
  });
});
