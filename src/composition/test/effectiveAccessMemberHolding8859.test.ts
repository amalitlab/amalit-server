/**
 * amalit-server#8859 slice A2: does `effectiveAccess` over-report for a canonical App member holding whose owner has no
 * licensed Agent? The enforced gates answer a holding reached under its App by `memberHolding.licensed` (a no refuses,
 * internal#5): the owner is admitted only while they actively subscribe to an Agent installed and licensed in the App.
 * The audit's strict-owner branch grants the owner FULL with no licence check. This compares the audit with the enforced
 * read and write gates, for an owner with and without a licensed Agent, and for the two ways the owner reaches the row:
 * acting as themselves with no App selected, and under the App the holding is held in.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory, filterReadableMemoryIds } from '../../modules/core/mcp/access-control.js';
import {
  getAccessibleMemoryIds, requireMemoryWriteAccess, type Context,
} from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { resolvers } from '../api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;

const w: Record<string, string> = {};
const tag = `ea8859${Math.floor(Math.random() * 1_000_000)}`;

/** The owner acting as themselves, no App selected (a portal sign-in). */
const asSelf = (): AuthContext => ({ userId: w.owner, roles: ['READER'], clientId: `user:${w.owner}`, signInCredential: true }) as AuthContext;
/** The owner's own user key under the App the holding is held in: the call is judged as that App. */
const inHoldingApp = (): AuthContext => ({ ...asSelf(), apiKeyId: generateId(), appId: w.app }) as AuthContext;
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth }) as unknown as Context;
/** True when the gate admits, false when it refuses (a GraphQLError); any other failure is a fault and is thrown. */
const allowed = async (p: Promise<unknown>) => { try { await p; return true; } catch (e) { if (e instanceof GraphQLError) return false; throw e; } };

async function enforced(auth: AuthContext) {
  const row = await db.memory.findUniqueOrThrow({ where: { id: w.holding! } });
  return {
    read: await canReadMemory(db, auth, w.holding!, { explicitRef: true }),
    write: await canWriteToMemory(db, auth, w.holding!, { explicitRef: true }),
    readImplicit: await canReadMemory(db, auth, w.holding!),
    writeImplicit: await canWriteToMemory(db, auth, w.holding!),
    filterRead: (await filterReadableMemoryIds(db, auth, [w.holding!])).has(w.holding!),
    graphqlRead: [...(await getAccessibleMemoryIds(ctxOf(auth), w.holding!) as Iterable<string>)].includes(w.holding!),
    graphqlWrite: await allowed(requireMemoryWriteAccess(ctxOf(auth), row.id)),
  };
}

async function audited() {
  const a = await Q.effectiveAccess({}, { user: w.owner, resource: `hrn:mem:${(await db.memory.findUniqueOrThrow({ where: { id: w.holding! } })).urn}` }, ctxOf(asSelf()));
  return { read: a.canRead as boolean, write: a.canWrite as boolean };
}

async function world(licensed: boolean) {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: `${tag}-o`, urn: `${tag}-o` } });
  w.owner = (await db.user.create({ data: { handle: `${tag}-owner`, email: `${tag}-owner@example.test`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: w.owner!, role: 'CONTRIBUTOR' } });
  const sys = await db.memory.create({ data: { id: generateId(), name: 'sys', urn: `${tag}-o:sys`, class: 'system', organizationId: org.id } });
  w.agent = (await db.agent.create({ data: { id: generateId(), name: 'a', urn: `${tag}-o:a`, organizationId: org.id, systemMemoryId: sys.id } })).id;
  w.app = (await db.app.create({ data: { id: generateId(), name: `${tag}-app`, urn: `${tag}-o:app`, organizationId: org.id } })).id;
  await db.appAgent.create({ data: { appId: w.app, agentId: w.agent } });
  if (licensed) await db.agentSubscription.create({ data: { userId: w.owner!, agentId: w.agent, activatedAt: new Date() } });
  w.holding = (await db.memory.create({
    data: {
      id: generateId(), name: 'holding', urn: `${tag}-o:holding`, class: 'personal', userId: w.owner, organizationId: org.id,
      appId: w.app, userMemoryOfAgentId: w.agent, appMemberHolding: true,
    },
  })).id;
}

/** The doors the audit's own question covers, by name, so a disagreement names its door. */
const standing = (e: Awaited<ReturnType<typeof enforced>>) => ({
  read: { explicit: e.read, implicit: e.readImplicit, batch: e.filterRead, graphql: e.graphqlRead },
  write: { explicit: e.write, implicit: e.writeImplicit, graphql: e.graphqlWrite },
});

describe('#8859 A2: effectiveAccess against the enforced gates for a canonical holding', () => {
  beforeEach(() => { for (const k of Object.keys(w)) delete w[k]; });

  // The audit answers a subject's STANDING access: a direct user with no App or session context (effectiveAccess.ts header),
  // and it is never more permissive than the real gates. For the holding's owner as themselves, every enforced door agrees
  // with it, licensed Agent or not: the licence (`memberHolding.licensed`) judges a holding reached UNDER its App.
  it.each([[true], [false]])('the owner as themselves, licensed Agent=%s: the audit equals every enforced door', async (licensed) => {
    await world(licensed);
    const audit = await audited();
    const doors = standing(await enforced(asSelf()));
    expect(doors.read).toEqual({ explicit: audit.read, implicit: audit.read, batch: audit.read, graphql: audit.read });
    expect(doors.write).toEqual({ explicit: audit.write, implicit: audit.write, graphql: audit.write });
    expect(audit).toEqual({ read: true, write: true });
  });

  // ACCEPTED BY DESIGN, not a suspected bug (#8859 A2, effectiveAccess.ts header: the audit is a direct user's STANDING access,
  // with no App or session context; it never claims more than the gates give that same user acting as themselves). Under an App
  // selection the gates narrow an implicit reference for an unlicensed owner; the audit has no App to select, so it does not.
  // The `apiKeyId` below is any non-empty id: the gates read only its presence (the owner acts as themselves) and `appId` (the
  // App the call is judged as); the control is that the licensed owner, same credential, is admitted, and the unlicensed owner
  // differs from the no-App case only by the licence.
  // The documented difference, pinned so a change to either side is seen: under the holding's own App, an owner with no
  // licensed Agent is refused the implicit MCP read, write and batch read (the licence replaces the owner arm); the owner's
  // explicit reference and the GraphQL doors still open their own row, and the audit, which has no App context, stays true.
  it('under the holding\'s App, an unlicensed owner is refused where the call is implicit; a licensed owner is not', async () => {
    await world(false);
    const unlicensed = await enforced(inHoldingApp());
    // The GraphQL doors, which do not ask the licence, admit the owner's own row: pinned so the admission is visible.
    expect(unlicensed).toMatchObject({ readImplicit: false, writeImplicit: false, filterRead: false, read: true, write: true, graphqlRead: true, graphqlWrite: true });
    expect(await audited()).toEqual({ read: true, write: true });
    await world(true);
    expect(await enforced(inHoldingApp())).toMatchObject({ readImplicit: true, writeImplicit: true, filterRead: true });
    // Control: the same credential and App, no licensed Agent, and only that differs.
    await world(false);
    const noApp = await enforced(asSelf());
    expect(noApp).toMatchObject({ readImplicit: true, writeImplicit: true, filterRead: true });
  });

  it('another user has no standing access to the holding, licensed Agent or not', async () => {
    await world(false);
    const other = (await db.user.create({ data: { handle: `${tag}-other`, email: `${tag}-other@example.test`, roles: ['READER'] } })).id;
    const otherAuth = { userId: other, roles: ['READER'], clientId: `user:${other}`, signInCredential: true } as AuthContext;
    const holding = await db.memory.findUniqueOrThrow({ where: { id: w.holding! } });
    // An organization admin of the holding's organization is no more the owner than a stranger is.
    const admin = (await db.user.create({ data: { handle: `${tag}-admin`, email: `${tag}-admin@example.test`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: holding.organizationId!, userId: admin, role: 'ADMIN' } });
    const adminAuth = { userId: admin, roles: ['READER'], clientId: `user:${admin}`, signInCredential: true } as AuthContext;
    // The enforced gates refuse them, every door (read and write, MCP and GraphQL)...
    for (const who of [otherAuth, adminAuth]) {
      expect(await enforced(who)).toEqual({
        read: false, write: false, readImplicit: false, writeImplicit: false, filterRead: false, graphqlRead: false, graphqlWrite: false,
      });
    }
    // ...and the audit, asked by the person themselves, answers no access, or refuses as not found (a GraphQLError), never read or write.
    try {
      const a = await Q.effectiveAccess({}, { user: other, resource: `hrn:mem:${holding.urn}` }, ctxOf(otherAuth));
      expect(a.canRead).toBe(false);
      expect(a.canWrite).toBe(false);
    } catch (e) {
      expect(e).toBeInstanceOf(GraphQLError);
      expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
    }
  });
});
