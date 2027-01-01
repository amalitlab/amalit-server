/**
 * The ORDER in which the install doors resolve their two refs (cor:api:140:02).
 * The App is the resource and the Agent the counterparty: the caller's App audience gate runs first, the Agent
 * resolves after. Pinned at both doors (GraphQL createNode and updateNode with `install`), deterministically: every
 * row is one sequential call, never a sample, so the both-missing row cannot depend on how two lookups race.
 *
 * Every refusal row asserts the concrete code it expects (not only that two answers agree), a positive control shows
 * the same call succeeds for a manager before the state under test is applied, and a refused call must leave no
 * memory, node or revision behind.
 *
 * Contract rows: a stranger gets the one unknown-App answer (APP_NOT_FOUND) for real/real, missing/real, real/missing
 * and missing/missing, by URN and by id; a manager's missing Agent is AGENT_NOT_FOUND; a member who reaches the App
 * without managing it is FORBIDDEN whatever the Agent ref names; an uninstalled,
 * org-deleted or App-deleted App refuses a stranger with the same answer as a missing App, whatever the Agent.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { formatGraphQLError as formatError } from '../../modules/core/api/graphql/formatError.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { withInstallMemory } from '../../modules/platform/api/graphql/schema/installMemory.js';

const Mutations = resolvers.Mutation as Record<string, (parent: unknown, args: unknown, ctx: Context) => Promise<unknown>>;
const contextFor = (userId?: string): Context => ({ db, userId, roles: ['READER'], workerCredential: null });

const UNKNOWN_APP = 'APP_NOT_FOUND';
const MISSING_APP_REF = 'mf-org.com:no-such-app';
const MISSING_AGENT_REF = 'hrn:agent:mf-org.com:no-such-agent';
const CANARY_AGENT_REF = 'hdr_user_CANARY0123456789abcdef'; // no URN grammar admits it

type Person = { id: string };
let org: { id: string; urn: string };
let manager: Person, member: Person, stranger: Person;
let agent: { id: string };
let app: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'mf-org', urn: 'mf-org.com' } });
  const makeUser = (n: number) => db.user.create({ data: { id: generateId(), githubId: 904_700 + n, githubUsername: `ido-${n}`, roles: ['READER'] }, select: { id: true } });
  manager = await makeUser(1); member = await makeUser(2); stranger = await makeUser(3);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  agent = await Mutations.createAgent!({}, { orgRef: org.id, name: 'Team Agent' }, contextFor(manager.id)) as { id: string };
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
});

type Door = 'createNode' | 'updateNode';
const DOORS: Door[] = ['createNode', 'updateNode'];

type Answer = { ok: true } | { ok: false; code: string; message: string; extensions: Record<string, unknown> };

/** One call at a door, answered as the wire shows it. Only a typed refusal is an answer: a fault, or a throw with no code, fails the test. */
async function callDoor(door: Door, who: Person | null, appRef: string, agentRef: string, loc = 'ido'): Promise<Answer> {
  const input = door === 'createNode'
    ? { install: { appRef, agentRef }, loc, name: loc, content: 'c' }
    : { install: { appRef, agentRef }, loc, content: 'c2' };
  try {
    await Mutations[door]!({}, { input }, contextFor(who?.id));
    return { ok: true };
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    const graphQlError = e instanceof GraphQLError ? e : new GraphQLError(e.message, { originalError: e });
    const formatted = formatError(graphQlError.toJSON() as never, graphQlError) as { message: string; extensions?: Record<string, unknown> };
    const { stacktrace: _stacktrace, ...extensions } = (formatted.extensions ?? {}) as Record<string, unknown>;
    if (typeof extensions.code !== 'string' || extensions.code === 'INTERNAL_SERVER_ERROR') throw e;
    return { ok: false, code: extensions.code, message: formatted.message, extensions };
  }
}

/** What a write would leave behind: every memory, every node as stored (so an in-place update shows) and every revision. A refused call must not change it. */
async function writtenState() {
  const [memories, nodes, revisions] = await Promise.all([
    db.memory.findMany({ select: { id: true, updatedAt: true }, orderBy: { id: 'asc' } }),
    db.node.findMany({ select: { id: true, updatedAt: true, content: true }, orderBy: { id: 'asc' } }),
    db.nodeRevision.findMany({ select: { id: true }, orderBy: { id: 'asc' } }),
  ]);
  return JSON.stringify({ memories, nodes, revisions });
}

/** An answer with the caller's own App ref swapped for a placeholder, so a miss and a hit compare byte for byte. */
const withoutAppRef = (a: Answer, appRef: string): Answer =>
  a.ok ? a : { ...a, message: a.message.split(appRef).join('<app>'), extensions: JSON.parse(JSON.stringify(a.extensions).split(appRef).join('<app>')) };

/** Assert a refusal with exactly this code, and that the call wrote nothing. */
async function expectRefusedWithoutWriting(door: Door, who: Person | null, appRef: string, agentRef: string, code: string, loc = 'ido'): Promise<Answer> {
  const before = await writtenState();
  const answer = await callDoor(door, who, appRef, agentRef, loc);
  expect(answer).toMatchObject({ ok: false, code });
  expect(await writtenState()).toEqual(before);
  return answer;
}

describe.each(DOORS)('%s: a stranger gets one answer in every row', (door) => {
  it('the same unknown-App answer for real/real, missing/real, real/missing and missing/missing', async () => {
    const realRealAnswer = await expectRefusedWithoutWriting(door, stranger, app.urn, agent.id, UNKNOWN_APP);
    const missingRealAnswer = await expectRefusedWithoutWriting(door, stranger, MISSING_APP_REF, agent.id, UNKNOWN_APP);
    const realMissingAnswer = await expectRefusedWithoutWriting(door, stranger, app.urn, MISSING_AGENT_REF, UNKNOWN_APP);
    const missingMissingAnswer = await expectRefusedWithoutWriting(door, stranger, MISSING_APP_REF, MISSING_AGENT_REF, UNKNOWN_APP);
    const expected = withoutAppRef(missingRealAnswer, MISSING_APP_REF);
    expect(withoutAppRef(realRealAnswer, app.urn)).toEqual(expected);
    expect(withoutAppRef(realMissingAnswer, app.urn)).toEqual(expected);
    expect(withoutAppRef(missingMissingAnswer, MISSING_APP_REF)).toEqual(expected);
  });

  it('the same holds when the App is named by id', async () => {
    const unknownId = generateId();
    const realAppAnswer = await expectRefusedWithoutWriting(door, stranger, app.id, MISSING_AGENT_REF, UNKNOWN_APP);
    const missingAppAnswer = await expectRefusedWithoutWriting(door, stranger, unknownId, MISSING_AGENT_REF, UNKNOWN_APP);
    expect(withoutAppRef(realAppAnswer, app.id)).toEqual(withoutAppRef(missingAppAnswer, unknownId));
  });
});

describe.each(DOORS)('%s: a caller who reaches the App', (door) => {
  it('positive control: a manager with an installed Agent succeeds', async () => {
    if (door === 'updateNode') expect(await callDoor('createNode', manager, app.urn, agent.id)).toEqual({ ok: true });
    expect(await callDoor(door, manager, app.urn, agent.id)).toEqual({ ok: true });
  });

  it('a manager with a missing Agent gets AGENT_NOT_FOUND and writes nothing', async () => {
    await expectRefusedWithoutWriting(door, manager, app.urn, MISSING_AGENT_REF, 'AGENT_NOT_FOUND');
  });

  // hadron-internal#208: the manage check precedes the Agent resolution, so a member cannot tell an Agent that exists
  // (this App's, or another tenant's) from one that does not, or from a ref that does not parse.
  it('a member without manage gets one FORBIDDEN answer whatever the Agent ref names', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other-org.com' } });
    const otherAdmin = await db.user.create({ data: { id: generateId(), githubId: 904_704, githubUsername: 'ido-4', roles: ['READER'] }, select: { id: true } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: other.id, userId: otherAdmin.id, role: 'ADMIN' } });
    const foreign = await Mutations.createAgent!({}, { orgRef: other.id, name: 'Foreign Agent' }, contextFor(otherAdmin.id)) as { id: string };
    const installed = await expectRefusedWithoutWriting(door, member, app.urn, agent.id, 'FORBIDDEN');
    for (const agentRef of [foreign.id, MISSING_AGENT_REF, generateId(), CANARY_AGENT_REF]) {
      expect(await expectRefusedWithoutWriting(door, member, app.urn, agentRef, 'FORBIDDEN')).toEqual(installed);
    }
  });
});

// The check before the Agent resolves reads without locks, so the held check inside the write transaction still decides:
// a manager demoted between the two is refused. The demotion commits as the transaction is opened, after the first check.
describe('a manage right revoked after the first check', () => {
  it('is refused by the in-transaction re-check, and nothing is written', async () => {
    // Also a plain member of the App, so the demotion takes the manage right and leaves the caller a participant.
    await db.appMember.create({ data: { appId: app.id, userId: manager.id, role: 'member' } });
    const ctx = contextFor(manager.id);
    expect(await withInstallMemory(ctx, { appRef: app.urn, agentRef: agent.id }, async () => 'ran')).toBe('ran');
    let demoted = false;
    const demoting = new Proxy(db, {
      get: (t, k) => (k === '$transaction'
        ? async (...args: unknown[]) => {
          await db.orgMember.updateMany({ where: { organizationId: org.id, userId: manager.id }, data: { role: 'READER' } });
          demoted = true;
          return (t.$transaction as (...a: unknown[]) => Promise<unknown>).apply(t, args);
        }
        : (t as any)[k]),
    }) as typeof db;
    const before = await writtenState();
    await expect(withInstallMemory({ ...ctx, db: demoting }, { appRef: app.urn, agentRef: agent.id }, async () => 'ran'))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(demoted).toBe(true);
    expect(await writtenState()).toEqual(before);
  });
});

describe.each(DOORS)('%s: a signed-out caller', (door) => {
  it('is refused UNAUTHENTICATED before any ref resolves, whatever the refs name', async () => {
    await expectRefusedWithoutWriting(door, null, app.urn, agent.id, 'UNAUTHENTICATED');
    await expectRefusedWithoutWriting(door, null, MISSING_APP_REF, MISSING_AGENT_REF, 'UNAUTHENTICATED');
  });
});

describe.each(DOORS)('%s: state refusals answer only after the gate', (door) => {
  const states: Record<string, () => Promise<unknown>> = {
    uninstalled: () => db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } }),
    appDeleted: () => db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } }),
    orgDeleted: () => db.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } }),
  };
  for (const [name, applyState] of Object.entries(states)) {
    it(`${name}: the same call succeeds before it and is refused after it, and a stranger learns nothing`, async () => {
      // Positive control: the manager's write is accepted until the state is applied.
      if (door === 'updateNode') expect(await callDoor('createNode', manager, app.urn, agent.id)).toEqual({ ok: true });
      expect(await callDoor(door, manager, app.urn, agent.id)).toEqual({ ok: true });
      await applyState();
      const missing = withoutAppRef(await expectRefusedWithoutWriting(door, stranger, MISSING_APP_REF, MISSING_AGENT_REF, UNKNOWN_APP), MISSING_APP_REF);
      for (const agentRef of [agent.id, MISSING_AGENT_REF]) {
        const answer = await expectRefusedWithoutWriting(door, stranger, app.urn, agentRef, UNKNOWN_APP);
        expect(withoutAppRef(answer, app.urn)).toEqual(missing);
      }
      // The manager's own write is refused too, on a fresh loc, so the state itself caused it: with a no-op state this call would be answered differently.
      await expectRefusedWithoutWriting(door, manager, app.urn, agent.id, UNKNOWN_APP, 'ido-after-state');
    });
  }
});
