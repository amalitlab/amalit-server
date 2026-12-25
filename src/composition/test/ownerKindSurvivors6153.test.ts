/**
 * #6153: pins for the owner-kind mutants the first run let survive. This file loads neither the composition nor the
 * GraphQL resolvers, so the slot `ownerKinds` is filled here by the test setup alone (`./registerHooks.ts`).
 *
 * - The test setup registers platform's kinds (the composition is not loaded here, so nothing else does).
 * - The `app` view lists a context's memories in their stored order: the installed owners' items in the order they were
 *   added, then the context's own memories.
 * - A brought owner of a column no scope kind is registered for is nobody's: with only the context's kind registered, a
 *   key does not reach an installed owner's scope, a name does not resolve to it, and a trigger refuses it.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { coreNeeds, type OwnerKind } from '../../modules/core/needs.js';
import { platformOwnerKindList, platformOwnerKinds } from '../../modules/platform/lib/ownerKinds.js';
import {
  appScopeMemoryIds,
  canReadScope,
  readableScopesWhere,
  resolveScopeByNameInApp,
  resolveScopeForTrigger,
} from '../../modules/core/lib/scopes.js';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';

const s = generateId().toLowerCase().slice(-8);
const w = {} as Record<string, any>;
const key = () => ({ db, appId: w.app.id, appKeyId: 'k', roles: [] }) as unknown as Context;
const admin = () => ({ db, userId: w.admin, roles: ['READER'] }) as unknown as Context;

/** Only the kinds named stay registered under platform's name; returns nothing (afterEach puts platform's list back). */
function onlyKinds(...words: string[]): void {
  const kept: readonly OwnerKind[] = platformOwnerKinds.filter((k) => words.includes(k.word));
  coreNeeds.provide('ownerKinds', 'platform', () => kept);
}
afterEach(() => { coreNeeds.provide('ownerKinds', 'platform', platformOwnerKindList); });

beforeAll(async () => {
  w.org = await db.organization.create({ data: { name: 'sv', urn: `sv-${s}.example` } });
  w.admin = (await db.user.create({ data: { handle: `sv-admin-${s}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: w.org.id, userId: w.admin, role: 'ADMIN' } });
  w.app = await db.app.create({ data: { organizationId: w.org.id, name: 'sv app', urn: `${w.org.urn}:svapp` } });
  w.agent = await db.agent.create({ data: { organizationId: w.org.id, name: 'sv agent', urn: `${w.org.urn}:svagent`, visibility: 'ORGANIZATION' } });
  await db.appAgent.create({ data: { appId: w.app.id, agentId: w.agent.id } });
  const mem = async (n: string, extra: Record<string, unknown> = {}) =>
    db.memory.create({ data: { id: generateId(), organizationId: w.org.id, urn: `${w.org.urn}:${n}`, name: n, class: 'knowledge', visibility: 'ORGANIZATION', ...extra } as never });
  const t0 = Date.now() - 60_000;
  w.m1 = await mem('svm1', { createdAt: new Date(t0) });
  w.m2 = await mem('svm2', { createdAt: new Date(t0 + 1000) });
  w.own = await mem('svown', { appId: w.app.id, class: 'app', visibility: null, createdAt: new Date(t0 - 1000) });
  // Added second-first, so the order the items were added is not the order the memories were made.
  await db.agentMemoryItem.create({ data: { agentId: w.agent.id, memoryId: w.m2.id, createdAt: new Date(t0 + 2000) } });
  await db.agentMemoryItem.create({ data: { agentId: w.agent.id, memoryId: w.m1.id, createdAt: new Date(t0 + 3000) } });
  w.agentScope = await db.scope.create({ data: { name: 'svshared', agentId: w.agent.id } });
}, 60_000);

describe('#6153: owner-kind mutant survivors', () => {
  it('the test setup registers platform\'s kinds (the composition is not loaded in this file)', () => {
    expect(coreNeeds.providers().ownerKinds).toEqual(['platform']);
    expect(coreNeeds.each('ownerKinds')[0]!()).toBe(platformOwnerKinds);
  });

  it('the `app` view lists the installed owners\' items in the order they were added, then the context\'s own memories', async () => {
    expect(await appScopeMemoryIds(db, w.app.id)).toEqual([w.m2.id, w.m1.id, w.own.id]);
  });

  it('a brought owner of an unregistered column is nobody\'s, while its kind is registered it is reached', async () => {
    // Both kinds registered: the key reaches the installed Agent's scope, a name resolves to it, a trigger takes it.
    expect(await canReadScope(key(), w.agentScope)).toBe(true);
    expect(await db.scope.count({ where: { AND: [await readableScopesWhere(key(), []), { id: w.agentScope.id }] } })).toBe(1);
    expect((await resolveScopeByNameInApp(admin(), 'svshared', w.app.id)).winner?.id).toBe(w.agentScope.id);
    expect(await resolveScopeForTrigger(admin(), w.app.id, w.agentScope.id)).toBe(w.agentScope.id);

    onlyKinds('APP');
    expect(await canReadScope(key(), w.agentScope)).toBe(false);
    expect(await db.scope.count({ where: { AND: [await readableScopesWhere(key(), []), { id: w.agentScope.id }] } })).toBe(0);
    expect(await resolveScopeByNameInApp(admin(), 'svshared', w.app.id)).toEqual({ winner: null, shadowed: [], ambiguousAmong: [] });
    await expect(resolveScopeForTrigger(admin(), w.app.id, w.agentScope.id)).rejects.toThrow("No readable scope matches in this App's context.");
  });
});
