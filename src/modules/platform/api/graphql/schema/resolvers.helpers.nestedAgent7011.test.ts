/**
 * #7011 — the two conditions of the nested-Agent read gates that no other test held. Both gates live in
 * `resolvers.helpers.nestedAgent.ts`; this file pins WHO may read, not how many queries the read costs. The two mutations
 * it must catch: (a) `readableNestedAgent` lets an App's live install decide for a caller that also has a user or an
 * impersonation (the `!ctx.userId && !ctx.impersonation` test dropped); (b) `directReadableAgentFilter` lists a person's
 * own Agents for an impersonated session (the `!ctx.impersonation` test dropped).
 *
 * 1. `readableNestedAgent`: only a PURE App-key caller (an App, no user, no impersonation) reads a non-public Agent on
 *    the strength of the App's live install. A caller with an App AND a user, or an impersonated session, falls through
 *    to the person's own access (an org member with an App and a user does get the Agent).
 * 2. `directReadableAgentFilter`: an impersonated session must not list the impersonated person's own Agents; the person
 *    does, in their own session.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { ImpersonationContext } from '../../../../auth/lib/auth/impersonation.js';
import { readableNestedAgent, type NestedAgentRow } from './resolvers.helpers.nestedAgent.js';

// The one Agent field resolver this file calls, typed by its call shape instead of `any`.
type ExtendedByResolver = (agent: { id: string }, args: { first: number }, ctx: Context) => Promise<{ items: Array<{ id: string }> }>;
const A = resolvers.Agent as unknown as { extendedBy: ExtendedByResolver };

let n: number;
let orgId: string;
let owner: string;
let stranger: string;
let appId: string;
let installed: NestedAgentRow;
let member: string;

const user = async (h: string) => (await db.user.create({ data: { id: generateId(), name: h, handle: `${h}-${n}`, roles: ['READER'] } })).id;
const impersonating = (orgOf: string): ImpersonationContext => ({ sessionId: generateId(), actorUserId: stranger, orgId: orgOf, expiresAt: new Date(Date.now() + 3_600_000) });

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1e6);
  const org = await db.organization.create({ data: { id: generateId(), name: 'O', urn: `na-o-${n}.example` }, select: { id: true } });
  orgId = org.id;
  owner = await user('own');
  stranger = await user('str');
  member = await user('mem');
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: member, role: 'READER' } });
  const { app } = await createDbAppWithKey(db, `na-app-${n}`, orgId);
  appId = app.id;
  // A private (ORGANIZATION) Agent of the App's own org that the App has installed and is licensed for: the pure App key
  // reads it on the install alone; the strangers below are not members of the org.
  installed = await db.agent.create({
    data: { id: generateId(), urn: `na-o-${n}.example:installed`, name: 'installed', organizationId: orgId, visibility: 'ORGANIZATION' },
  });
  await createDbAppAgent(db, appId, installed.id);
});

describe('#7011 readableNestedAgent: the App-key arm is for a pure App key only', () => {
  it('control: a pure App key reads the installed private Agent', async () => {
    const ctx: Context = { workerCredential: null, db, appId, roles: ['READER'] };
    expect(await readableNestedAgent(ctx, installed)).toMatchObject({ id: installed.id });
  });

  it('an App session with a signed-in user who has no access of their own gets null', async () => {
    const ctx: Context = { workerCredential: null, db, appId, userId: stranger, roles: ['READER'] };
    expect(await readableNestedAgent(ctx, installed)).toBeNull();
  });

  // A positive control, not a mutation catcher: the org member reads the Agent on their own membership, so it passes with or
  // without the `!ctx.userId` condition. It shows the fall-through reaches the person's access; the stranger test above is
  // the one that catches the mutation.
  it('control: an org member with an App and a user falls through to their own access and gets the Agent', async () => {
    const ctx: Context = { workerCredential: null, db, appId, userId: member, roles: ['READER'] };
    expect(await readableNestedAgent(ctx, installed)).toMatchObject({ id: installed.id });
  });

  it('an impersonated session gets null, whatever mix of App and user it carries', async () => {
    // `noUser` is the one that isolates impersonation: an App and no user, so only the impersonation condition keeps the
    // install arm from reading the Agent. `withUser` is also stopped by the user condition. (An impersonated session with
    // no App has no install to lean on, so it would pin nothing about the impersonation condition: not tested here.)
    const withUser: Context = { workerCredential: null, db, appId, userId: owner, impersonation: impersonating(orgId), roles: ['READER'] };
    // An App with an impersonation and no user is not a shape a real session takes (an impersonated session carries the
    // impersonated person); it is built here only to reach the install arm with the user condition out of the way.
    const noUser: Context = { workerCredential: null, db, appId, impersonation: impersonating(orgId), roles: ['READER'] };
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
    // A PUBLIC Agent that also extends the base is listed for everyone, so the negative assertion below cannot pass on an empty list.
    const pub = await db.agent.create({
      data: { id: generateId(), organizationId: orgId, urn: `na-o-${n}.example:pub`, name: 'pub', visibility: 'PUBLIC', extendsAgentId: base.id },
    });
    const list = async (c: Context) => (await A.extendedBy({ id: base.id }, { first: 20 }, c) as { items: Array<{ id: string }> }).items.map((i) => i.id);

    expect(await list({ workerCredential: null, db, userId: owner, roles: ['READER'] })).toEqual(expect.arrayContaining([mine.id, pub.id]));
    const impersonated: Context = { workerCredential: null, db, userId: owner, impersonation: impersonating(orgId), roles: ['READER'] };
    const seen = await list(impersonated);
    expect(seen).toContain(pub.id);
    expect(seen).not.toContain(mine.id);
  });
});
