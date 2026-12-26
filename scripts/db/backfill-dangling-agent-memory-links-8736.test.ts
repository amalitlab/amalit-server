/** #8736: the one-off backfill that removes the Agent-memory links that already dangle. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { removeDanglingAgentLinks } from '../../src/modules/platform/lib/agentMemoryLinkCascade.js';
import { main } from './backfill-dangling-agent-memory-links-8736.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const TAG = 'db.backfill_dangling_agent_memory_links_8736';
let agentId: string;
let liveOrg: string;
let goneOrg: string;

const mem = async (organizationId: string, slug: string, deletedAt: Date | null = null) =>
  (await db.memory.create({ data: { id: generateId(), name: slug, urn: `bf8736:${slug}`, class: 'knowledge', organizationId, deletedAt } })).id;
const link = async (memoryId: string, deletedAt: Date | null = null) =>
  (await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read', deletedAt } })).id;
const run = async (argv: string[]) => {
  const lines: string[] = [];
  const code = await main(argv, { env: process.env, log: (l) => lines.push(l) });
  return { code, lines };
};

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
});
