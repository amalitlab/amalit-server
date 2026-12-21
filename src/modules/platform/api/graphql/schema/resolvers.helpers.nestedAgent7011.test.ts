/**
 * #7011 — the two conditions of the nested-Agent read gates that no other test held (the security seat's mutants M2 and
 * M4 on #7004). Both gates live in `resolvers.helpers.nestedAgent.ts`; this file pins WHO may read, not how many queries
 * the read costs.
 *
 * 1. `readableNestedAgent`: only a PURE App-key caller (an App, no user, no impersonation) reads a non-public Agent on
 *    the strength of the App's live install. A caller with an App AND a user, or an impersonated session, falls through
 *    to the person's own access.
 * 2. `directReadableAgentFilter`: an impersonated session must not list the impersonated person's own Agents; the person
 *    does, in their own session.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { readableNestedAgent } from './resolvers.helpers.nestedAgent.js';

const A = resolvers.Agent as any;

let n: number;
let orgId: string;
let owner: string;
let stranger: string;
let appId: string;
let installed: { id: string; deletedAt: Date | null; visibility: string; organizationId: string | null; ownerUserId: string | null };

const user = async (h: string) => (await db.user.create({ data: { id: generateId(), name: h, handle: `${h}-${n}`, roles: ['READER'] } })).id;
const impersonating = (orgOf: string) => ({ adminUserId: stranger, targetUserId: owner, orgId: orgOf });

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1e6);
  const org = await db.organization.create({ data: { id: generateId(), name: 'O', urn: `na-o-${n}.example` }, select: { id: true } });
  orgId = org.id;
  owner = await user('own');
  stranger = await user('str');
  const { app } = await createDbAppWithKey(db, `na-app-${n}`, orgId);
  appId = app.id;
  // A private (ORGANIZATION) Agent of the App's own org that the App has installed and is licensed for: the pure App key
  // reads it on the install alone; the strangers below are not members of the org.
  installed = await db.agent.create({
    data: { id: generateId(), urn: `na-o-${n}.example:installed`, name: 'installed', organizationId: orgId, visibility: 'ORGANIZATION' },
  }) as never;
  await createDbAppAgent(db, appId, installed.id);
});

describe('#7011 readableNestedAgent: the App-key arm is for a pure App key only', () => {
  it('control: a pure App key reads the installed private Agent', async () => {
    const ctx: Context = { db, appId, roles: ['READER'] };
    expect(await readableNestedAgent(ctx, installed)).toMatchObject({ id: installed.id });
  });

  it('an App session with a signed-in user who has no access of their own gets null', async () => {
    const ctx: Context = { db, appId, userId: stranger, roles: ['READER'] };
    expect(await readableNestedAgent(ctx, installed)).toBeNull();
  });

  it('an impersonated session gets null, with or without an App', async () => {
    const withUser = { db, appId, userId: owner, impersonation: impersonating(orgId), roles: ['READER'] } as unknown as Context;
    const noUser = { db, appId, impersonation: impersonating(orgId), roles: ['READER'] } as unknown as Context;
    expect(await readableNestedAgent(withUser, installed)).toBeNull();
    expect(await readableNestedAgent(noUser, installed)).toBeNull();
  });
});

describe('#7011 directReadableAgentFilter: the own-Agent arm is not for an impersonated session', () => {
  it('a person-owned private Agent that extends a readable base is in extendedBy for its owner, not for an impersonation of them', async () => {
    const base = await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `na-o-${n}.example:base`, name: 'base', visibility: 'PUBLIC' } });
    const mine = await db.agent.create({
      data: { id: generateId(), urn: `na-${n}.example:mine`, name: 'mine', ownerUserId: owner, visibility: 'PERSONAL', extendsAgentId: base.id },
    });
    const list = async (c: Context) => (await A.extendedBy({ id: base.id }, { first: 20 }, c) as { items: Array<{ id: string }> }).items.map((i) => i.id);

    expect(await list({ db, userId: owner, roles: ['READER'] })).toContain(mine.id);
    const impersonated = { db, userId: owner, impersonation: impersonating(orgId), roles: ['READER'] } as unknown as Context;
    expect(await list(impersonated)).not.toContain(mine.id);
  });
});
