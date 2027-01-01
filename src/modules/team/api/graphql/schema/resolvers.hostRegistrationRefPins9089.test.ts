/**
 * #9089: three pins the review of #9083 (the `ref` of a registerHost answer, #9059) left open. Each is a P3 test gap; the
 * behaviour is right today.
 *
 *  1. A worker listed twice under a padded or case-variant spelling is still one worker: the duplicate check keys on the
 *     resolved worker id, so the one-sent-ref guarantee holds however the host spelled it.
 *  2. The field is reachable through the EXECUTED schema (`registerHost { workers { ref } }`, `hostRegistrations`), not only
 *     as a resolver result and an SDL parse, so a type-level allow-list that left `ref` out would be caught.
 *  3. `ref` answers `null`, never the worker id, for a stored worker the request did not list (what a concurrent second
 *     registration leaves behind). The field holds only text the host itself sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError, buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { ensureAgentTeamHost, joinHostForKey } from '../../../test/agentTeamHost.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let manager: { id: string };
let agent: { id: string };
let app: { id: string; urn: string };
let otherApp: { id: string; urn: string };
let kit: { id: string; slug: string };
let ada: { id: string; slug: string };
let zed: { id: string; slug: string };
let hostKey: { id: string };

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, appId = app.id): Context => ({ workerCredential: null, db, appId, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const managerCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;

const mkWorker = (name: string, appId = app.id, agentId = agent.id) =>
  db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name, slug: `${name.toLowerCase()}-${generateId().slice(-6)}` },
    select: { id: true, slug: true },
  });
const urnOf = (w: { slug: string }) => composeWorkerUrn(app.urn, w.slug);

const entry = (ref: string, family = 'claude') => ({ worker: ref, family, worktrees: ['wt'] });
const register = (workers: unknown[]) =>
  M.registerHost({}, { input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers } }, keyCtx(hostKey));
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return (e as GraphQLError).extensions?.code;
  }
  return undefined;
};
/** The registered answer rows as [workerId, ref], in workerId order. */
const pairs = (answer: { workers: any[] }) => answer.workers.map((w) => [w.workerId, w.ref]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Ref', urn: `ref9089-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 90 * 1_000_000 + n, githubUsername: `r9089-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, managerCtx());
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  kit = await mkWorker('Kit');
  ada = await mkWorker('Ada');
  zed = await mkWorker('Zed');
  hostKey = await mkKey(app.id, 'orca1');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, managerCtx());
  await ensureAgentTeamHost(db, app.id, 'orca1');
});

/** Runs a document through the executed schema, with the same field resolvers the server uses. */
const fieldResolver = (p: any, a: any, c: any, i: any) =>
  typeof (resolvers as any)[i.parentType.name]?.[i.fieldName] === 'function'
    ? (resolvers as any)[i.parentType.name][i.fieldName](p, a, c, i)
    : defaultFieldResolver(p, a, c, i);
const run = (source: string, contextValue: Context, variableValues?: Record<string, unknown>) =>
  graphql({ schema: buildSchema(typeDefs as unknown as string), source, variableValues, contextValue, fieldResolver });

describe('#9089 item 1: a padded or case-variant duplicate', () => {
  const DUPLICATE = /listed twice/;

  it('a name resolves padded and in another case, and each spelling alone is accepted with its own ref', async () => {
    expect(pairs(await register([entry(' kit ')]))).toEqual([[kit.id, ' kit ']]);
    expect(pairs(await register([entry('KIT')]))).toEqual([[kit.id, 'KIT']]);
  });

  it.each([
    ['Kit', ' kit '],
    [' kit ', 'Kit'],
    ['Kit', 'kit'],
    ['KIT', 'Kit'],
  ])('%j and %j name one Worker: refused as listed twice, and nothing is stored', async (a, b) => {
    const err: any = await register([entry(a), entry(b)]).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions.code).toBe('BAD_HOST_REGISTRATION');
    expect(err.message).toMatch(DUPLICATE);
    expect(await db.hostRegistrationWorker.count({ where: { workerId: kit.id } })).toBe(0);
  });
});

describe('#9089 item 2: ref through the executed schema', () => {
  const REGISTER = `mutation($input: RegisterHostInput!) {
    registerHost(input: $input) { workers { workerId ref family } refusedWorkers { worker code } }
  }`;
  const READ = `query($appRef: String!) { hostRegistrations(appRef: $appRef) { workers { workerId ref } } }`;
  const PAGE = `query($appRef: String!) { hostRegistrationsPage(appRef: $appRef) { items { workers { workerId ref } } } }`;

  it('registerHost { workers { ref } } answers each ref as the host wrote it', async () => {
    const input = { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers: [entry(kit.id), entry(urnOf(ada)), entry(' zed ')] };
    const out = await run(REGISTER, keyCtx(hostKey), { input });
    expect(out.errors).toBeUndefined();
    const rows = (out.data as any).registerHost.workers.map((w: any) => [w.workerId, w.ref]);
    expect(rows.sort()).toEqual([[kit.id, kit.id], [ada.id, urnOf(ada)], [zed.id, ' zed ']].sort());
  });

  it('hostRegistrations and hostRegistrationsPage, read through the schema, answer ref: null for every Worker', async () => {
    await register([entry('Kit'), entry(urnOf(ada))]);
    const list = await run(READ, managerCtx(), { appRef: app.id });
    expect(list.errors).toBeUndefined();
    expect((list.data as any).hostRegistrations[0].workers.map((w: any) => w.ref)).toEqual([null, null]);
    const page = await run(PAGE, managerCtx(), { appRef: app.id });
    expect(page.errors).toBeUndefined();
    expect((page.data as any).hostRegistrationsPage.items[0].workers.map((w: any) => w.ref)).toEqual([null, null]);
  });
});

describe('#9089 item 3: a stored worker the request did not list answers ref: null, never its id', () => {
  /**
   * A concurrent second registration by the same host can store a worker between this call's write and its read of the
   * stored list. The test builds that: the first read of the registration's workers (registerHost's own answer) finds Zed
   * stored too, though this request listed only Kit.
   */
  const withConcurrentWorker = (extra: { id: string }): Context => {
    const real = keyCtx(hostKey);
    let done = false;
    const registration = new Proxy((db as any).hostRegistration, {
      get(target, prop) {
        if (prop !== 'findMany') return Reflect.get(target, prop);
        return async (args: any) => {
          if (!done && args?.include?.workers) {
            done = true;
            const reg = await db.hostRegistration.findFirstOrThrow({ where: { appId: app.id, hostId: 'orca1' }, select: { id: true } });
            await db.hostRegistrationWorker.create({ data: { registrationId: reg.id, workerId: extra.id, family: 'claude', worktrees: ['wt'] } as any });
          }
          return target.findMany(args);
        };
      },
    });
    const proxied = new Proxy(db, {
      get(target, prop) {
        if (prop === 'hostRegistration') return registration;
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    return { ...real, db: proxied } as Context;
  };

  it('the worker this request listed answers its sent ref; the other answers null', async () => {
    const a = await M.registerHost(
      {},
      { input: { appRef: app.id, label: 'Orca', pollIntervalSeconds: 600, workers: [entry('Kit')] } },
      withConcurrentWorker(zed),
    );
    // #9128: the setup, stated: Zed is stored although this request listed only Kit.
    expect(await db.hostRegistrationWorker.count({ where: { workerId: zed.id } })).toBe(1);
    expect(pairs(a)).toEqual([[kit.id, 'Kit'], [zed.id, null]].sort((x, y) => String(x[0]).localeCompare(String(y[0]))));
  });
});
