/**
 * #8772 — `App.viewerManageSources` reads the memberships ONCE: the fold that decides "manages" and the sources that say
 * why come from the same rows, and `App.viewerManages` shares them in the same request. The answers are unchanged: the
 * table below was written against the two-read code and holds on both. The degrade (admitted, no source) is a structured
 * line with the ids as fields.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { redirectLogOutput } from '../../../../../shared/lib/log/index.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { appManageFactsBatch, managesAppBatch } from '../../../lib/auth/appManagement.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const server = new ApolloServer({ typeDefs, resolvers });

let users: Record<string, string>;
let apps: Record<string, string>;
let orgId: string;

const mkUser = async (label: string, roles: Array<'READER' | 'ADMIN' | 'OWNER'> = ['READER']) =>
  (await db.user.create({ data: { id: generateId(), name: label, handle: `${label}${generateId().slice(-6)}`, roles } })).id;
const mkApp = async (data: Record<string, unknown>) => {
  const id = generateId();
  await db.app.create({ data: { id, name: `App ${id}`, urn: `app-${id}`, ...data } as never });
  return id;
};
const orgMemberOf = (userId: string, role: 'ADMIN' | 'OWNER' | 'READER') =>
  db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role } });
const ownerRow = (appId: string, userId: string) => db.appMember.create({ data: { appId, userId, role: 'owner' } });

beforeEach(async () => {
  await cleanDb(db);
  users = {
    platform: await mkUser('platform', ['ADMIN']),
    platformOwner: await mkUser('powner', ['OWNER']),
    orgAdmin: await mkUser('oadmin'),
    orgReader: await mkUser('oreader'),
    appOwner: await mkUser('aowner'),
    person: await mkUser('person'),
    // Every claim at once: the platform and org arms settle the fold early, the rest must still be named.
    everything: await mkUser('every', ['ADMIN']),
    stranger: await mkUser('stranger'),
  };
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'O', urn: `o-${generateId()}` } })).id;
  await orgMemberOf(users.orgAdmin!, 'ADMIN');
  await orgMemberOf(users.orgReader!, 'READER');
  await orgMemberOf(users.appOwner!, 'READER');
  await orgMemberOf(users.everything!, 'OWNER');
  apps = {
    org: await mkApp({ organizationId: orgId }),
    person: await mkApp({ ownerUserId: users.person }),
    mine: await mkApp({ ownerUserId: users.everything }),
  };
  await ownerRow(apps.org!, users.appOwner!);
  await ownerRow(apps.org!, users.everything!);
  await ownerRow(apps.mine!, users.everything!);
});

const loadApps = () => db.app.findMany({ select: { id: true, organizationId: true, ownerUserId: true } });
const callerOf = async (userId: string, client: unknown = db) => ({
  db: client as typeof db,
  userId,
  roles: (await db.user.findUniqueOrThrow({ where: { id: userId }, select: { roles: true } })).roles as string[],
  workerCredential: null,
});

/** `user → app → sources`, one line per claim; an App not named has none. */
const EXPECTED: Record<string, Record<string, string[]>> = {
  platform: { org: ['platform-role:ADMIN'], person: ['platform-role:ADMIN'], mine: ['platform-role:ADMIN'] },
  platformOwner: { org: ['platform-role:OWNER'], person: ['platform-role:OWNER'], mine: ['platform-role:OWNER'] },
  orgAdmin: { org: ['org-role:ADMIN'] },
  orgReader: {},
  appOwner: { org: ['app-member:owner'] },
  person: { person: ['owner:owner'] },
  everything: {
    org: ['platform-role:ADMIN', 'org-role:OWNER', 'app-member:owner'],
    person: ['platform-role:ADMIN'],
    mine: ['owner:owner', 'platform-role:ADMIN', 'app-member:owner'],
  },
  stranger: {},
};

describe('#8772: the answers are unchanged', () => {
  it('names the same sources for every user and App, and a source exactly where managesAppBatch says true', async () => {
    const rows = await loadApps();
    const nameOf = new Map(Object.entries(apps).map(([name, id]) => [id, name]));
    for (const [user, userId] of Object.entries(users)) {
      const caller = await callerOf(userId);
      const sources = (await appManageFactsBatch(caller, rows)).sources;
      const got = Object.fromEntries(
        [...sources].filter(([, list]) => list.length > 0).map(([id, list]) => [nameOf.get(id)!, list.map((s) => `${s.kind}:${s.role}`)]),
      );
      expect(got, user).toEqual(EXPECTED[user]);
      const verdict = await managesAppBatch(caller, rows, 'manage');
      for (const app of rows) expect(verdict.get(app.id), `${user} ${nameOf.get(app.id)}`).toBe(sources.get(app.id)!.length > 0);
    }
  });
});

const membershipCounter = () => {
  const reads = { orgMember: 0, appMember: 0 };
  const client = db.$extends({
    query: {
      orgMember: { async findMany({ args, query }) { reads.orgMember++; return query(args); } },
      appMember: { async findMany({ args, query }) { reads.appMember++; return query(args); } },
    },
  });
  return { reads, client };
};

describe('#8772: one read', () => {
  it('appManageFactsBatch asks each membership table once', async () => {
    // An org admin: nothing settles the org App by identity, so the fold itself has to read.
    const { reads, client } = membershipCounter();
    (await appManageFactsBatch(await callerOf(users.orgAdmin!, client), await loadApps())).sources;
    expect(reads).toEqual({ orgMember: 1, appMember: 1 });
  });

  it('viewerManages and viewerManageSources in one request share that pair', async () => {
    const ask = async (fields: string) => {
      const { reads, client } = membershipCounter();
      const result = await server.executeOperation(
        { query: `{ apps(limit: 100) { items { id ${fields} } } }` },
        { contextValue: { db: client, userId: users.orgAdmin, roles: ['READER'] } as never as Context },
      );
      const body = (result.body as { singleResult: { errors?: unknown; data?: any } }).singleResult;
      expect(body.errors).toBeUndefined();
      return { reads, items: body.data.apps.items as Array<Record<string, unknown>> };
    };
    const bare = await ask('');
    const both = await ask('viewerManages viewerManageSources { source }');
    expect(both.items.map((a) => [a.viewerManages, (a.viewerManageSources as unknown[]).length])).toEqual([[true, 1]]);
    expect({ orgMember: both.reads.orgMember - bare.reads.orgMember, appMember: both.reads.appMember - bare.reads.appMember })
      .toEqual({ orgMember: 1, appMember: 1 });
  });

  it('viewerManageSources asked alone names them, with that pair: the batch holds the Apps of either field', async () => {
    const ask = async (fields: string) => {
      const { reads, client } = membershipCounter();
      const result = await server.executeOperation(
        { query: `{ apps(limit: 100) { items { id ${fields} } } }` },
        { contextValue: { db: client, userId: users.orgAdmin, roles: ['READER'] } as never as Context },
      );
      const body = (result.body as { singleResult: { errors?: unknown; data?: any } }).singleResult;
      expect(body.errors).toBeUndefined();
      return { reads, items: body.data.apps.items as Array<{ viewerManageSources?: unknown }> };
    };
    const bare = await ask('');
    const alone = await ask('viewerManageSources { source }');
    expect(alone.items.map((a) => a.viewerManageSources)).toEqual([[{ source: 'ORG_ROLE' }]]);
    expect({ orgMember: alone.reads.orgMember - bare.reads.orgMember, appMember: alone.reads.appMember - bare.reads.appMember })
      .toEqual({ orgMember: 1, appMember: 1 });
  });

  it('viewerManages alone still asks nothing for an App the identity already settles', async () => {
    const { reads, client } = membershipCounter();
    const rows = (await loadApps()).filter((a) => a.id === apps.person);
    await managesAppBatch(await callerOf(users.person!, client), rows, 'manage');
    expect(reads).toEqual({ orgMember: 0, appMember: 0 });
  });
});

describe('#8772: the degrade is a structured line', () => {
  it('an App admitted with no source to name logs the App and the user as fields, and answers []', async () => {
    // A drift of the rules, forced: the admin row comes back without its role, so the org arm admits and names nothing.
    const roleless = db.$extends({
      query: { orgMember: { async findMany({ args, query }) { return (await query(args)).map((r) => ({ ...r, role: undefined })); } } },
    });
    const rows = (await loadApps()).filter((a) => a.id === apps.org);
    const lines: Array<Record<string, unknown>> = [];
    const undo = redirectLogOutput((line) => lines.push(JSON.parse(line) as Record<string, unknown>), 'warn');
    try {
      const got = (await appManageFactsBatch(await callerOf(users.orgAdmin!, roleless), rows)).sources;
      expect(got.get(apps.org!)).toEqual([]);
    } finally {
      undo();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', event: 'app.manage_sources_unnamed', appId: apps.org, userId: users.orgAdmin });
    expect(lines[0]!.msg).not.toContain(apps.org);
    expect(lines[0]!.msg).not.toContain(users.orgAdmin);
  });
});
