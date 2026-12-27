/** #8736: the one-off backfill that removes the Agent-memory links that already dangle. */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import type { PrismaClient } from '../../src/generated/prisma/index.js';
import { removeDanglingAgentLinks } from '../../src/modules/platform/lib/agentMemoryLinkCascade.js';
import { main } from './backfill-dangling-agent-memory-links-8736.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const TAG = 'db.backfill_dangling_agent_memory_links_8736';
// #8847 item 3: the script builds its own client from the URL it is handed. Hand it this worker's test database by name,
// never the whole environment, and refuse to run against anything that is not a test database.
const TEST_URL = process.env.DATABASE_URL ?? '';
const isTestDatabase = (url: string) => { try { return /^\/hadron_test(_|$)/.test(new URL(url).pathname); } catch { return false; } };
let agentId: string;
let liveOrg: string;
let goneOrg: string;

const mem = async (organizationId: string, slug: string, deletedAt: Date | null = null) =>
  (await db.memory.create({ data: { id: generateId(), name: slug, urn: `bf8736:${slug}`, class: 'knowledge', organizationId, deletedAt } })).id;
const link = async (memoryId: string, deletedAt: Date | null = null) =>
  (await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read', deletedAt } })).id;
const run = async (argv: string[]) => {
  const lines: string[] = [];
  const code = await main(argv, { env: { DATABASE_URL: TEST_URL }, log: (l) => lines.push(l) });
  return { code, lines };
};

beforeAll(() => {
  if (!isTestDatabase(TEST_URL)) throw new Error('the backfill test runs only against a hadron_test database');
});

beforeEach(async () => {
  await cleanDb(db);
  liveOrg = (await db.organization.create({ data: { id: generateId(), name: 'live', urn: 'live8736' } })).id;
  goneOrg = (await db.organization.create({ data: { id: generateId(), name: 'gone', urn: 'gone8736', deletedAt: new Date() } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: liveOrg, urn: 'live8736:a', name: 'a' } })).id;
});

describe('#8736 backfill', () => {
  it('the dry run counts the dangling links, by live and soft-deleted row, and writes nothing', async () => {
    await link(await mem(liveOrg, 'tomb', new Date()));
    await link(await mem(goneOrg, 'orphan'), new Date());
    await link(await mem(liveOrg, 'fine'));
    const { code, lines } = await run([]);
    expect(code).toBe(0);
    expect(lines).toEqual([`${TAG} dry_run dangling=2 live=1 soft_deleted=1`]);
    expect(await db.agentMemoryItem.count()).toBe(3);
  });

  it('--apply removes exactly the dangling links and a second run finds nothing', async () => {
    const keep = await link(await mem(liveOrg, 'fine'));
    await link(await mem(liveOrg, 'tomb', new Date()));
    await link(await mem(goneOrg, 'orphan'));
    const first = await run(['--apply']);
    expect(first.code).toBe(0);
    expect(first.lines).toEqual([`${TAG} before dangling=2 live=2 soft_deleted=0`, `${TAG} applied removed=2`]);
    expect((await db.agentMemoryItem.findMany()).map((r) => r.id)).toEqual([keep]);
    expect((await run(['--apply'])).lines).toEqual([`${TAG} before dangling=0 live=0 soft_deleted=0`, `${TAG} applied removed=0`]);
  });

  it('a usage error or a missing URL writes nothing and exits 2', async () => {
    expect((await run(['--wat'])).code).toBe(2);
    expect(await main([], { env: {}, log: () => {} })).toBe(2);
  });

  it('an explicit --dry-run writes nothing', async () => {
    await link(await mem(liveOrg, 'tomb', new Date()));
    expect((await run(['--dry-run'])).lines).toEqual([`${TAG} dry_run dangling=1 live=1 soft_deleted=0`]);
    expect(await db.agentMemoryItem.count()).toBe(1);
  });

  it('removes in several batches, reports the running total after each, and keeps what is live', async () => {
    const keep = await link(await mem(liveOrg, 'fine'));
    for (let i = 0; i < 5; i++) await link(await mem(liveOrg, `tomb${i}`, new Date()));
    const totals: number[] = [];
    expect(await removeDanglingAgentLinks(db, 2, (n) => totals.push(n))).toBe(5);
    expect(totals).toEqual([2, 4, 5]);
    expect((await db.agentMemoryItem.findMany()).map((r) => r.id)).toEqual([keep]);
  });

  it('the script is handed this worker\'s test database, and nothing else of the environment (#8847 item 3)', () => {
    expect(isTestDatabase(TEST_URL)).toBe(true);
    expect(isTestDatabase('postgresql://holger@localhost:5432/hadron')).toBe(false);
    expect(isTestDatabase('postgresql://holger@localhost:5432/hadron_testing')).toBe(false);
  });

  it('a memory restored between the select and the delete keeps its live link (#8847 item 1)', async () => {
    const restored = await mem(liveOrg, 'restored', new Date());
    const kept = await link(restored);
    // The batch is selected while the memory is deleted; the memory is restored before the batch is deleted.
    const racing = {
      agentMemoryItem: {
        findMany: async (args: Parameters<typeof db.agentMemoryItem.findMany>[0]) => {
          const rows = await db.agentMemoryItem.findMany(args);
          await db.memory.update({ where: { id: restored }, data: { deletedAt: null } });
          return rows;
        },
        deleteMany: (args: Parameters<typeof db.agentMemoryItem.deleteMany>[0]) => db.agentMemoryItem.deleteMany(args),
      },
    } as unknown as Pick<PrismaClient, 'agentMemoryItem'>;
    expect(await removeDanglingAgentLinks(racing, 10)).toBe(0);
    expect((await db.agentMemoryItem.findMany()).map((r) => r.id)).toEqual([kept]);
  });

  it('a batch whose rows were all restored meanwhile does not end the run: later dangling rows are still removed (BLIND B1)', async () => {
    const restored = await mem(liveOrg, 'restored-first', new Date());
    const kept = await link(restored);
    const later = await link(await mem(liveOrg, 'still-deleted', new Date()));
    expect(kept < later).toBe(true); // the restored link is the first batch of one
    let selects = 0;
    const racing = {
      agentMemoryItem: {
        findMany: async (args: Parameters<typeof db.agentMemoryItem.findMany>[0]) => {
          const rows = await db.agentMemoryItem.findMany(args);
          if (++selects === 1) await db.memory.update({ where: { id: restored }, data: { deletedAt: null } });
          return rows;
        },
        deleteMany: (args: Parameters<typeof db.agentMemoryItem.deleteMany>[0]) => db.agentMemoryItem.deleteMany(args),
      },
    } as unknown as Pick<PrismaClient, 'agentMemoryItem'>;
    expect(await removeDanglingAgentLinks(racing, 1)).toBe(1);
    expect((await db.agentMemoryItem.findMany()).map((r) => r.id)).toEqual([kept]);
  });

  it('stops when a select returns the very batch that deleted nothing, rather than looping (#8847 item 1)', async () => {
    let selects = 0;
    const stuck = {
      agentMemoryItem: {
        findMany: async () => {
          if (++selects > 3) throw new Error('selected the same batch again');
          return [{ id: 'stuck' }];
        },
        deleteMany: async () => ({ count: 0 }),
      },
    } as unknown as Pick<PrismaClient, 'agentMemoryItem'>;
    expect(await removeDanglingAgentLinks(stuck, 10)).toBe(0);
    expect(selects).toBe(2);
  });
});
