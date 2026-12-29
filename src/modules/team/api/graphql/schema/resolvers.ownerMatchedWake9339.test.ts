/**
 * #9339 (QAOB design A) — the WRITE and READ half of the ticker flag `eventOwnTasksOnly` (the delivery half is
 * src/modules/team/lib/tickers/ownerMatchedWake9339.test.ts). It limits a ticker whose only event code is `assignment:matched`
 * to the tasks its subscriber owns. Dropping it admits every task, so it moves the event window up and is a wider edit, as
 * dropping the tag or the role filter is (#6311).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { readFileSync } from 'node:fs';
import { parse } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { teamChatMutations } from '../../../../platform/api/graphql/schema/resolvers.teamChat.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { mcpTickerInput } from '../../../mcp/tickerTools.js';

const M = resolvers.Mutation as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function expectBadInput(p: Promise<unknown>, text?: RegExp) {
  try {
    await p;
    expect.fail('expected BAD_USER_INPUT');
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    expect((e as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
    if (text) expect((e as GraphQLError).message).toMatch(text);
  }
}

let org: { id: string; urn: string };
let admin: { id: string };
let app: { id: string };
let post: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'ow-org', urn: `ow-org-${suffix}.com` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 9_339_500, githubUsername: `ow-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  post = vi.spyOn(teamChatMutations, 'createTeamChatMessage').mockResolvedValue({} as never);
});
afterEach(() => post.mockRestore());

const createTicker = (input: Record<string, unknown> = {}) =>
  M.createTicker({}, { appRef: app.id, input: { name: `T ${generateId().slice(-5)}`, cadenceSeconds: 600, ...input } }, ctx(admin.id));
const updateTicker = (id: string, input: Record<string, unknown>) => M.updateTicker({}, { ref: id, input }, ctx(admin.id));
const row = (id: string) => db.ticker.findUniqueOrThrow({ where: { id } });
const OWN = { eventReasons: ['assignment:matched'], eventOwnTasksOnly: true };

describe('create and read', () => {
  it('stores the flag with assignment:matched as the only code, and reads it back; the default is false', async () => {
    const t = await createTicker(OWN);
    expect(await row(t.id)).toMatchObject({ eventOwnTasksOnly: true, eventReasons: ['assignment:matched'] });
    expect(t.eventOwnTasksOnly).toBe(true);
    const plain = await createTicker({ eventReasons: ['assignment:matched'] });
    expect((await row(plain.id)).eventOwnTasksOnly).toBe(false);
    expect((await row((await createTicker({ eventReasons: ['task:finished'] })).id)).eventOwnTasksOnly).toBe(false);
  });

  it('is refused unless assignment:matched is the ticker\'s only event code (no code, another code, a second code), and writes nothing', async () => {
    for (const eventReasons of [undefined, ['task:finished'], ['assignment:matched', 'task:finished'], ['assignment:queued']]) {
      await expectBadInput(createTicker({ ...(eventReasons ? { eventReasons } : {}), eventOwnTasksOnly: true }), /eventOwnTasksOnly/);
    }
    expect(await db.ticker.count()).toBe(0);
  });

  it('false is accepted with any codes, as no flag', async () => {
    const t = await createTicker({ eventReasons: ['task:finished'], eventOwnTasksOnly: false });
    expect((await row(t.id)).eventOwnTasksOnly).toBe(false);
  });
});

describe('update', () => {
  it('absent is unchanged; true and false set it; setting it on a ticker with other codes is refused', async () => {
    const t = await createTicker(OWN);
    await updateTicker(t.id, { name: 'Renamed' });
    expect((await row(t.id)).eventOwnTasksOnly).toBe(true);
    await updateTicker(t.id, { eventOwnTasksOnly: false });
    expect((await row(t.id)).eventOwnTasksOnly).toBe(false);
    await updateTicker(t.id, { eventOwnTasksOnly: true });
    expect((await row(t.id)).eventOwnTasksOnly).toBe(true);
    const other = await createTicker({ eventReasons: ['task:finished'] });
    await expectBadInput(updateTicker(other.id, { eventOwnTasksOnly: true }), /eventOwnTasksOnly/);
  });

  it('a code added, or all codes removed, while the flag stays on is refused and writes nothing; the same edit that clears the flag is accepted', async () => {
    const t = await createTicker(OWN);
    await expectBadInput(updateTicker(t.id, { eventReasons: ['assignment:matched', 'task:finished'] }), /eventOwnTasksOnly/);
    await expectBadInput(updateTicker(t.id, { eventReasons: ['task:finished'] }), /eventOwnTasksOnly/);
    await expectBadInput(updateTicker(t.id, { eventReasons: [], reasons: ['EVERY_TICK'] }), /eventOwnTasksOnly|limit eventReasons/);
    expect(await row(t.id)).toMatchObject({ eventReasons: ['assignment:matched'], eventOwnTasksOnly: true });
    await updateTicker(t.id, { eventReasons: ['assignment:matched', 'task:finished'], eventOwnTasksOnly: false });
    expect(await row(t.id)).toMatchObject({ eventReasons: ['task:finished', 'assignment:matched'], eventOwnTasksOnly: false });
  });

  it('dropping the flag moves the event window up (it admits every task); turning it on or an unrelated edit does not', async () => {
    const t = await createTicker(OWN);
    const old = new Date(Date.now() - 3600_000);
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { name: 'Renamed' });
    expect((await row(t.id)).eventSince).toEqual(old);
    await updateTicker(t.id, { eventOwnTasksOnly: false });
    expect((await row(t.id)).eventSince!.getTime()).toBeGreaterThan(old.getTime());
    await db.ticker.update({ where: { id: t.id }, data: { eventSince: old } });
    await updateTicker(t.id, { eventOwnTasksOnly: true });
    expect((await row(t.id)).eventSince).toEqual(old);
  });

  it('dropping the flag is a wider edit: a non-manager owner cannot do it on a ticker another holder\'s worker is subscribed to; turning it on is a narrowing', async () => {
    const mk = (n: number) => db.user.create({ data: { id: generateId(), githubId: 9_339_600 + n, githubUsername: `w-${n}-${generateId().slice(-6)}`, roles: ['READER'] }, select: { id: true } });
    const [owner, other] = [await mk(1), await mk(2)];
    await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'member' } });
    await db.appMember.create({ data: { appId: app.id, userId: other.id, role: 'member' } });
    const agent = await db.agent.findFirstOrThrow({ where: { organizationId: org.id } });
    const worker = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Liam', slug: 'liam', heldByUserId: other.id, heldAt: new Date() },
    });
    const t = await M.createTicker({}, { appRef: app.id, input: { name: 'Shared', cadenceSeconds: 600, ...OWN } }, ctx(owner.id));
    await db.tickerSubscription.create({ data: { id: generateId(), tickerId: t.id, workerId: worker.id, createdBy: other.id } });
    const asOwner = (input: Record<string, unknown>) => M.updateTicker({}, { ref: t.id, input }, ctx(owner.id));
    await expect(asOwner({ eventOwnTasksOnly: false })).rejects.toMatchObject({ extensions: { code: 'TICKER_CADENCE_NEEDS_CONSENT' } });
    expect((await row(t.id)).eventOwnTasksOnly).toBe(true);
    await expect(updateTicker(t.id, { eventOwnTasksOnly: false })).resolves.toBeTruthy(); // a manager passes it
    await expect(asOwner({ eventOwnTasksOnly: true })).resolves.toBeTruthy(); // narrowing
    expect((await row(t.id)).eventOwnTasksOnly).toBe(true);
  });
});

describe('the read', () => {
  it('ticker, tickers and tickersPage return the field (not only the mutation that wrote it)', async () => {
    const t = await createTicker(OWN);
    const Q = resolvers.Query as any;
    expect((await Q.ticker({}, { ref: t.id }, ctx(admin.id))).eventOwnTasksOnly).toBe(true);
    expect((await Q.tickers({}, { appRef: app.id }, ctx(admin.id))).find((x: { id: string }) => x.id === t.id).eventOwnTasksOnly).toBe(true);
    const page = await Q.tickersPage({}, { appRef: app.id }, ctx(admin.id));
    expect((page.items ?? page.tickers ?? page.nodes ?? []).find((x: { id: string }) => x.id === t.id)?.eventOwnTasksOnly).toBe(true);
  });
});

describe('the surfaces', () => {
  it('the SDL declares the field on Ticker (non-null), TickerInput and TickerPatch (nullable), each with the #9339 note', () => {
    const doc = parse(typeDefs);
    const field = (type: string) => {
      const defs = doc.definitions.filter((d) => (d.kind === 'ObjectTypeDefinition' || d.kind === 'InputObjectTypeDefinition' || d.kind === 'ObjectTypeExtension' || d.kind === 'InputObjectTypeExtension') && d.name.value === type);
      const fields = defs.flatMap((d) => ('fields' in d && d.fields ? [...d.fields] : []));
      return fields.find((f) => f.name.value === 'eventOwnTasksOnly');
    };
    const typeText = (t: unknown): string => {
      const n = t as { kind: string; name?: { value: string }; type?: unknown };
      return n.kind === 'NonNullType' ? `${typeText(n.type)}!` : n.kind === 'ListType' ? `[${typeText(n.type)}]` : n.name!.value;
    };
    expect(typeText(field('Ticker')!.type)).toBe('Boolean!');
    expect(typeText(field('TickerInput')!.type)).toBe('Boolean');
    expect(typeText(field('TickerPatch')!.type)).toBe('Boolean');
    for (const t of ['Ticker', 'TickerInput', 'TickerPatch']) expect(field(t)!.description?.value).toMatch(/#9339/);
  });

  it('MCP hands the field through and declares it on create and update', () => {
    expect(mcpTickerInput({ name: 'T', eventReasons: ['assignment:matched'], eventOwnTasksOnly: true })).toEqual({ name: 'T', eventReasons: ['assignment:matched'], eventOwnTasksOnly: true });
    const src = readFileSync(new URL('../../../mcp/tickerTools.ts', import.meta.url), 'utf8');
    for (const shape of ['SHAPE_HADRON_TICKER_CREATE', 'SHAPE_HADRON_TICKER_UPDATE']) {
      const body = src.slice(src.indexOf(`const ${shape} = {`));
      expect(body.slice(0, body.indexOf('\n};'))).toContain('eventOwnTasksOnly');
    }
  });
});
