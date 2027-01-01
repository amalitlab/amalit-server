/**
 * #8826 (slice C2 of #6382): a guarded write reads only the Channel rows whose address overlaps the locs it
 * touches, not every Channel of the memory. `protectedLocsCovering` must answer exactly what `protectedLocsIn`
 * filtered by `locsOverlap` answers (cor:dmo:090:01, :02 unchanged), and the gates must ask it with their locs.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import * as protectedLoc from './protectedLoc.js';
import {
  assertLocWritable, LocProtectedError, locsOverlap, partitionProtected, protectedLocsIn,
  type ChannelReader, type ProtectedLoc,
} from './protectedLoc.js';

let memoryId: string;

/** Channel rows at `locs` (each with its own root node, as the schema requires); `dead` ones tombstoned. */
async function channelsAt(locs: string[], dead: string[] = []) {
  const roots = locs.map((loc) => ({ id: generateId(), memoryId, loc: `roots:${generateId()}`, name: loc }));
  await db.node.createMany({ data: roots });
  await db.channel.createMany({
    data: locs.map((loc, i) => ({
      id: generateId(), memoryId, loc, name: `ch ${loc}`, chatRootNodeId: roots[i]!.id,
      deletedAt: dead.includes(loc) ? new Date() : null,
    })),
  });
}

/** A ChannelReader that records every `where` it is asked and how many rows it returned (no vi.mock). */
function recordingReader() {
  const calls: Array<{ where: unknown; rows: number }> = [];
  const reader = {
    channel: {
      findMany: async (args: Parameters<typeof db.channel.findMany>[0]) => {
        const rows = await db.channel.findMany(args);
        calls.push({ where: args?.where, rows: rows.length });
        return rows;
      },
    },
  } as unknown as ChannelReader;
  return { reader, calls };
}

const byLoc = (entries: ProtectedLoc[]) => [...entries].sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));
const sortedLocs = (entries: ProtectedLoc[]) => entries.map((e) => `${e.loc}${e.live ? '' : ' (dead)'}`).sort();

beforeEach(async () => {
  await cleanDb(db);
  const { graph } = await createDbOrgAndGraph(db, { orgName: 'covering-org', graphName: 'covering/8826' });
  memoryId = graph.id;
});

describe('#8826 protectedLocsCovering answers what protectedLocsIn filtered by locsOverlap answers', () => {
  // A Channel UNDER a parent whose loc holds _, % or \ pins the LIKE arm's escaping in both directions: unescaped, `_`
  // and `%` over-match (dropped again by locsOverlap) and `\` under-matches; escaped twice, all three under-match.
  const CHANNELS = ['chats:team', 'chats:teamx', 'aXb:c', 'pZZq:c', 'a_b', 'a_b:c', 'p%q:c', 'b\\s:c', 'bs:c', 'deep:x:y', 'dead'];

  it.each<[string, string[], string[]]>([
    ['the target is a Channel loc', ['chats:team'], ['chats:team']],
    ['the target is under a Channel', ['chats:team:messages:1'], ['chats:team']],
    ['a Channel is under the target', ['chats'], ['chats:team', 'chats:teamx']],
    ['a Channel two levels under the target', ['deep'], ['deep:x:y']],
    ['the target is an ancestor between two levels', ['deep:x'], ['deep:x:y']],
    ['a shared prefix that is not a segment matches nothing', ['chats:tea'], []],
    ['chats:team does not reach chats:teamx', ['chats:team:m'], ['chats:team']],
    ['_ in the target is a literal, not a wildcard', ['a_b'], ['a_b', 'a_b:c']],
    ['_ in the target does not reach aXb', ['a_b:z'], ['a_b']],
    ['a target with _ and a Channel under a lookalike', ['a_b', 'zz'], ['a_b', 'a_b:c']],
    ['% in the target is a literal, not a wildcard', ['p%q'], ['p%q:c']],
    ['the lookalike itself is found', ['pZZq'], ['pZZq:c']],
    ['\\ in the target is a literal, not an escape', ['b\\s'], ['b\\s:c']],
    ['the \\ lookalike is not reached', ['bs'], ['bs:c']],
    ['a tombstoned Channel is included', ['dead:messages:1'], ['dead (dead)']],
    ['several locs at once', ['notes:a', 'chats:team:m', 'dead'], ['chats:team', 'dead (dead)']],
    ['a loc and its own descendant', ['chats', 'chats:team:m'], ['chats:team', 'chats:teamx']],
    ['nothing overlaps', ['notes:a'], []],
    ['no locs', [], []],
  ])('%s', async (_case, locs, expected) => {
    await channelsAt(CHANNELS, ['dead']);
    const covering = await protectedLoc.protectedLocsCovering(db, memoryId, locs);
    expect(sortedLocs(covering)).toEqual(expected);
    const filtered = (await protectedLocsIn(db, memoryId)).filter((e) => locs.some((loc) => locsOverlap(e.loc, loc)));
    // Whole entries, not only the locs: name, liveness, Channel id and owner are what the refusal is built from.
    expect(byLoc(covering)).toEqual(byLoc(filtered));
  });

  it.each([['a_b', 'a_b:c'], ['p%q', 'p%q:c'], ['b\\s', 'b\\s:c']])(
    'a delete of %s is refused by the Channel under it (%s)', async (parent, child) => {
      await channelsAt([child]); // the only Channel, so the refusal can only come from the LIKE arm
      const refused = await assertLocWritable(db, memoryId, parent, 'delete').then(() => null, (e) => e);
      expect(refused).toBeInstanceOf(LocProtectedError);
      expect((refused as LocProtectedError).extensions.protectedLoc).toBe(child);
    });

  it('a Channel in another memory is never returned', async () => {
    await channelsAt(['chats:team']);
    const { graph } = await createDbOrgAndGraph(db, { orgName: 'covering-other', graphName: 'covering/other' });
    expect(await protectedLoc.protectedLocsCovering(db, graph.id, ['chats:team'])).toEqual([]);
  });

  it('a batch larger than one query still finds every overlap, each once', async () => {
    await channelsAt(['chats:team', 'z:999']);
    const locs = [...Array.from({ length: 999 }, (_, i) => `z:${i}`), 'chats:team:m', 'chats:team:m'];
    const { reader, calls } = recordingReader();
    expect(sortedLocs(await protectedLoc.protectedLocsCovering(reader, memoryId, locs))).toEqual(['chats:team']);
    expect(calls.length).toBeGreaterThan(1);
  });
});

describe('#8826 the gates read only the overlapping Channels', () => {
  const MANY = Array.from({ length: 500 }, (_, i) => `chats:c${i}`);

  it('assertLocWritable on one write asks a where bounded by the write\'s loc, not the whole memory', async () => {
    await channelsAt(MANY);
    const { reader, calls } = recordingReader();
    await assertLocWritable(reader, memoryId, 'notes:a', 'create');
    expect(calls.length).toBe(1);
    expect(calls[0]!.where).not.toEqual({ memoryId });
    expect(JSON.stringify(calls[0]!.where)).toContain('notes:a');
    expect(calls[0]!.rows).toBe(0);
  });

  it('a write under one of 500 Channels reads that Channel only, and is refused as before', async () => {
    await channelsAt(MANY);
    const { reader, calls } = recordingReader();
    const refused = await assertLocWritable(reader, memoryId, 'chats:c7:messages:1', 'create').then(() => null, (e) => e);
    expect(refused).toBeInstanceOf(LocProtectedError);
    expect((refused as LocProtectedError).extensions.protectedLoc).toBe('chats:c7');
    expect(calls.map((c) => c.rows)).toEqual([1]);
  });

  it('the pattern ends at a segment: deleting chats:c1 reads chats:c1 alone, not chats:c10 to chats:c199', async () => {
    await channelsAt(MANY);
    const { reader, calls } = recordingReader();
    await expect(assertLocWritable(reader, memoryId, 'chats:c1', 'delete')).rejects.toBeInstanceOf(LocProtectedError);
    expect(calls.map((c) => c.rows)).toEqual([1]);
  });

  it('a delete of an ancestor of every Channel reads exactly the Channels under it', async () => {
    await channelsAt([...MANY, 'notes:x']);
    const { reader, calls } = recordingReader();
    await expect(assertLocWritable(reader, memoryId, 'chats', 'delete')).rejects.toBeInstanceOf(LocProtectedError);
    expect(calls.map((c) => c.rows)).toEqual([500]);
  });

  it('partitionProtected reads only the overlapping Channels', async () => {
    await channelsAt(MANY);
    const { reader, calls } = recordingReader();
    const split = await partitionProtected(reader, memoryId, ['notes:a', 'chats:c3:m']);
    expect(split.allowed).toEqual(['notes:a']);
    expect(split.refused.map((r) => r.channel.loc)).toEqual(['chats:c3']);
    expect(calls.map((c) => c.rows)).toEqual([1]);
  });
});

describe('#8826 the prefix index', () => {
  const STATEMENT = 'CREATE INDEX IF NOT EXISTS channels_memory_loc_prefix_idx ON channels (memory_id, loc text_pattern_ops);';
  const squash = (s: string) => s.replace(/\s+/g, ' ');

  it.each([
    'prisma/migrations/20261226120000_channels_memory_loc_prefix_idx/migration.sql',
    'prisma/post-push.sql',
  ])('%s creates the same index', (file) => {
    expect(squash(readFileSync(new URL(`../../../../${file}`, import.meta.url), 'utf8'))).toContain(STATEMENT);
  });

  it('exists on the test database with text_pattern_ops, and a second run changes nothing', async () => {
    const def = async () => db.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'channels' AND indexname = 'channels_memory_loc_prefix_idx'`;
    const before = await def();
    expect(before).toHaveLength(1);
    expect(before[0]!.indexdef).toContain('text_pattern_ops');
    await db.$executeRawUnsafe(STATEMENT);
    await db.$executeRawUnsafe(STATEMENT);
    expect(await def()).toEqual(before);
  });
});
