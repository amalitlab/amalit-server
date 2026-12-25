/**
 * #7755 (F1 of the blind review of #7741): how `amalit_list_scopes` reads the URNs of the Apps and Agents that own the
 * scopes of a page, and what it does when no module registered the owner's kind.
 *
 * - THE COST. `ownerUrns` asks the owner kind once per distinct owner and does not batch: the measured cost is still small,
 *   because the kinds read a removed owner too with `findUnique`, and Prisma combines the `findUnique` calls of one tick
 *   into one statement per model. Changing that read to `findFirst` would cost one statement per owner and no result would
 *   change, so the count is pinned here, in SQL statements (a client of this file's own logs them).
 * - THE FAULT. A scope whose owner column no registered kind claims is a wiring fault, never an answer: the owner reads throw
 *   `OwnerKindMissingError` (as `ownerTypeOf` does) rather than print the owner's id where its URN belongs. The list's own gates
 *   drop such a scope before `ownerUrns` is reached, so the throw is pinned on the function, not through the tool.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { coreNeeds } from '../needs.js';
import { OwnerKindMissingError } from '../lib/ownerKinds.js';
import { scopeOwnerUrn } from '../lib/scopes.js';
import { ownerUrns } from './scopeTools.js';

const OWNERS = 40;
const s = generateId().toLowerCase().slice(-8);
const w = {} as Record<string, any>;

/** The statements a client of this file's own runs for `work`: every one is logged by the client's `query` event. */
async function statementsOf(work: (client: PrismaClient) => Promise<void>): Promise<string[]> {
  const client = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
  const seen: string[] = [];
  client.$on('query' as never, ((e: { query: string }) => { seen.push(e.query); }) as never);
  try {
    await client.$connect();
    await work(client);
  } finally {
    await client.$disconnect();
  }
  return seen.filter((q) => /FROM "public"\."(agents|apps)"/.test(q));
}

const ownerKinds = coreNeeds.each('ownerKinds')[0]!;
afterEach(() => { coreNeeds.provide('ownerKinds', 'platform', ownerKinds); });

beforeAll(async () => {
  await cleanDb(db);
  w.org = await db.organization.create({ data: { name: `o${s}`, urn: `o${s}.example` } });
  w.admin = (await db.user.create({ data: { handle: `adm-${s}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: w.org.id, userId: w.admin, role: 'ADMIN' } });
  w.agents = [];
  w.apps = [];
  for (let i = 0; i < OWNERS; i++) {
    const agent = await db.agent.create({ data: { organizationId: w.org.id, name: `a${i}`, urn: `${w.org.urn}:agent${i}`, visibility: 'ORGANIZATION' } });
    const app = await db.app.create({ data: { organizationId: w.org.id, name: `p${i}`, urn: `${w.org.urn}:app${i}` } });
    await db.scope.create({ data: { name: `agent-scope-${i}`, agentId: agent.id } });
    await db.scope.create({ data: { name: `app-scope-${i}`, appId: app.id } });
    w.agents.push(agent);
    w.apps.push(app);
  }
}, 120_000);

describe('#7755 the cost of the owners\' URNs (F1)', () => {
  it.each(['agentId', 'appId'] as const)(`the %s kind reads ${OWNERS} distinct owners through ownerUrns in at most 3 statements, a removed owner\'s included`, async (column) => {
    const ids = (column === 'agentId' ? w.agents : w.apps).map((o: { id: string }) => o.id) as string[];
    const statements = await statementsOf(async (client) => {
      const urns = await ownerUrns(client as never, column, ids);
      expect(urns.size).toBe(OWNERS);
    });
    expect(ids).toHaveLength(OWNERS);
    expect(statements.length).toBeGreaterThan(0);
    // The measured cost is 2 to 3 statements (#7755: Prisma combines the `findUnique` calls of one tick per model, and a
    // combined read may be cut into a few); one per owner would be 40.
    expect(statements.length).toBeLessThanOrEqual(3);
  });

  it('the control: the same owners read with `findFirst` take one statement each, so the bound above can fail', async () => {
    const ids = w.agents.map((o: { id: string }) => o.id) as string[];
    const statements = await statementsOf(async (client) => {
      await Promise.all(ids.map((id) => client.agent.findFirst({ where: { id }, select: { urn: true } })));
    });
    expect(statements.length).toBe(OWNERS);
  });
});

describe('#7755 an owner kind nobody registered is a fault (F1, second half)', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());
  const without = (column: string) => coreNeeds.provide('ownerKinds', 'platform', () => ownerKinds().filter((k) => k.column !== column));

  it.each(['agentId', 'appId'])('scopeOwnerUrn throws OwnerKindMissingError for a scope of the unregistered column %s, and answers once it is registered', async (column) => {
    const scope = await db.scope.findFirstOrThrow({ where: { [column]: { not: null } } });
    expect(await scopeOwnerUrn(db, scope)).toMatch(/^o.*\.example:/);
    without(column);
    await expect(scopeOwnerUrn(db, scope)).rejects.toBeInstanceOf(OwnerKindMissingError);
  });

  it('a scope owned by an organization needs no kind', async () => {
    const scope = await db.scope.create({ data: { name: `org-scope-${s}`, organizationId: w.org.id } });
    try {
      coreNeeds.provide('ownerKinds', 'platform', () => []);
      expect(await scopeOwnerUrn(db, scope)).toBe(w.org.urn);
    } finally {
      await db.scope.delete({ where: { id: scope.id } });
    }
  });

  it.each(['agentId', 'appId'] as const)('ownerUrns of a page that names %s owners throws when the column is unregistered, and an empty page needs no kind', async (column) => {
    const ids = (column === 'agentId' ? w.agents : w.apps).slice(0, 3).map((o: { id: string }) => o.id) as string[];
    expect((await ownerUrns(db, column, [...ids, null])).size).toBe(3);
    without(column);
    await expect(ownerUrns(db, column, ids)).rejects.toBeInstanceOf(OwnerKindMissingError);
    expect((await ownerUrns(db, column, [null])).size).toBe(0);
  });
});
