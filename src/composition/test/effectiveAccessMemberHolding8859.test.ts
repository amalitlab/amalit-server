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
import { resolvers } from '../api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;

const w: Record<string, string> = {};
const tag = `ea8859${Math.floor(Math.random() * 1_000_000)}`;

/** The owner acting as themselves, no App selected (a portal sign-in). */
const asSelf = (): AuthContext => ({ userId: w.owner, roles: ['READER'], clientId: `user:${w.owner}`, signInCredential: true }) as AuthContext;
/** The owner's own user key under the App the holding is held in: the call is judged as that App. */
const inHoldingApp = (): AuthContext => ({ ...asSelf(), apiKeyId: generateId(), appId: w.app }) as AuthContext;
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth }) as unknown as Context;
const allowed = async (p: Promise<unknown>) => { try { await p; return true; } catch { return false; } };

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

/** The doors the audit's own question covers: the owner as themselves, with no App selected and with an explicit reference. */
const standing = (e: Awaited<ReturnType<typeof enforced>>) => ({
  read: [e.read, e.readImplicit, e.filterRead, e.graphqlRead],
  write: [e.write, e.writeImplicit, e.graphqlWrite],
});

describe('#8859 A2: effectiveAccess against the enforced gates for a canonical holding', () => {
  beforeEach(() => { for (const k of Object.keys(w)) delete w[k]; });

  // The audit answers a subject's STANDING access: a direct user with no App or session context (effectiveAccess.ts header),
  // and it is never more permissive than the real gates. For the holding's owner as themselves, every enforced door agrees
  // with it, licensed Agent or not: the licence (`memberHolding.licensed`) judges a holding reached UNDER its App.
  it.each([true, false])('the owner as themselves (licensed Agent: %s): the audit equals every enforced door', async (licensed) => {
    await world(licensed);
    const audit = await audited();
    const doors = standing(await enforced(asSelf()));
    expect(doors.read.every((d) => d === audit.read)).toBe(true);
    expect(doors.write.every((d) => d === audit.write)).toBe(true);
    expect(audit).toEqual({ read: true, write: true });
  });

  // The documented difference, pinned so a change to either side is seen: under the holding's own App, an owner with no
  // licensed Agent is refused the implicit MCP read, write and batch read (the licence replaces the owner arm); the owner's
  // explicit reference and the GraphQL doors still open their own row, and the audit, which has no App context, stays true.
  it('under the holding\'s App, an unlicensed owner is refused where the call is implicit; a licensed owner is not', async () => {
    await world(false);
    const unlicensed = await enforced(inHoldingApp());
    expect(unlicensed).toMatchObject({ readImplicit: false, writeImplicit: false, filterRead: false, read: true, write: true });
    expect(await audited()).toEqual({ read: true, write: true });
    await world(true);
    expect(await enforced(inHoldingApp())).toMatchObject({ readImplicit: true, writeImplicit: true, filterRead: true });
  });

  it('another user has no standing access to the holding, licensed Agent or not', async () => {
    await world(false);
    const other = (await db.user.create({ data: { handle: `${tag}-other`, email: `${tag}-other@example.test`, roles: ['READER'] } })).id;
    const a = await Q.effectiveAccess(
      {}, { user: other, resource: `hrn:mem:${(await db.memory.findUniqueOrThrow({ where: { id: w.holding! } })).urn}` },
      ctxOf({ userId: other, roles: ['READER'], clientId: `user:${other}`, signInCredential: true } as AuthContext),
    ).catch(() => null);
    // Refused as not found, or answered with no access: never read or write.
    expect(a === null || (a.canRead === false && a.canWrite === false)).toBe(true);
  });
});
