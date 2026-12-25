/**
 * hadron-internal#71: createMemory with a supplied slug, cloneMemory, extractParentNodeToMemory and (QACZ = A) the
 * updateMemory rename answer an address that a memory already holds with one refusal, MEMORY_NAME_UNAVAILABLE, the same for every holder: the caller's own
 * memory, one they can read, one they cannot, and another person's deleted personal or private memory. The message and
 * extensions name no URN, slug, holder or class, nor the slug the caller sent (hrn:node:hadronmemory.com:specs:cor:api:140:03).
 *
 * The full refusal (name, message, extensions) is compared per holder kind and per door, so a door that answers one
 * holder differently fails here. Clone, extract and rename are also pinned for a holder that commits after the door's
 * pre-check read: the write meets it, and the answer must be the same refusal (as createMemory's #6081 path is).
 *
 * Unchanged and pinned as controls: a derived slug (no `slug`) never refuses (hrn:node:hadronmemory.com:specs:cor:urn:010:01),
 * and a deleted holder the caller may reclaim is still reclaimed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { memoryMutations } from './resolvers.mutation.memory.js';
import { getAccessibleMemoryIds, type Context } from './resolvers.helpers.js';

const ORG = 'name-unavailable-71';
const M = memoryMutations as any;

let orgId: string;
let adminId: string; // the caller: an org ADMIN, so every door's own gate admits it
let aliceId: string; // another member, who holds memories the caller cannot read
let carolId: string; // a CONTRIBUTOR, for the personal/private create

const as = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });

/** The refusal exactly as a client receives it. */
async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (e: any) {
    return { name: e?.name, message: e?.message, extensions: e?.extensions };
  }
  throw new Error('expected a refusal');
}

/** The one answer every door gives for every holder. */
const EXPECTED = {
  name: 'GraphQLError',
  message: 'That name can\'t be used for a memory here. Choose another one.',
  extensions: { code: 'MEMORY_NAME_UNAVAILABLE' },
};

/** The holder kinds; each puts a memory at `${ORG}:<slug>`. */
const HOLDERS = {
  'the caller\'s own memory': (slug: string) => holder(slug, { class: 'private', userId: adminId }),
  'a memory the caller can read': (slug: string) => holder(slug, { class: 'knowledge', visibility: 'ORGANIZATION' }),
  'another member\'s private memory': (slug: string) => holder(slug, { class: 'private', userId: aliceId }),
  'another member\'s personal memory': (slug: string) => holder(slug, { class: 'personal', userId: aliceId }),
  'another member\'s deleted personal memory': (slug: string) =>
    holder(slug, { class: 'personal', userId: aliceId, deletedAt: new Date() }),
  'another member\'s deleted private memory': (slug: string) =>
    holder(slug, { class: 'private', userId: aliceId, deletedAt: new Date() }),
} as const;

function holder(slug: string, data: Record<string, unknown>) {
  return db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: `${ORG}:${slug}`, name: slug, ...data } as never,
  });
}

/** A source memory of the caller's with one parent node and a child, for clone and extract. */
async function source() {
  const src = await M.createMemory({}, { orgRef: orgId, name: `src ${generateId().slice(-6)}`, vectorIndexEnabled: false }, as(adminId));
  const parent = await db.node.create({ data: { id: generateId(), memoryId: src.id, loc: 'sec', name: 'Sec', content: 'x' } });
  await db.node.create({ data: { id: generateId(), memoryId: src.id, loc: 'sec:child', name: 'Child', content: 'y' } });
  return { src, parent };
}

const DOORS = {
  createMemory: async (slug: string) => M.createMemory({}, { orgRef: orgId, name: 'Anything', slug, vectorIndexEnabled: false }, as(adminId)),
  cloneMemory: async (slug: string) => {
    const { src } = await source();
    return M.cloneMemory({}, { ref: src.id, targetUrn: `hrn:mem:${ORG}:${slug}` }, as(adminId));
  },
  extractParentNodeToMemory: async (slug: string) => {
    const { parent } = await source();
    return M.extractParentNodeToMemory({}, { parentRef: parent.id, targetUrn: `hrn:mem:${ORG}:${slug}` }, as(adminId));
  },
  updateMemory: async (slug: string) => M.updateMemory({}, { ref: (await mover()).id, urn: slug }, as(adminId)),
} as const;

/** How many memory rows each door's own setup creates before the attempt (a source, or the memory to rename). */
const SETUP_ROWS: Record<keyof typeof DOORS, number> = { createMemory: 0, cloneMemory: 1, extractParentNodeToMemory: 1, updateMemory: 1 };

/** A memory of the org's that the caller (an ADMIN) may rename. */
const mover = () => holder(`mover-${generateId().slice(-6).toLowerCase()}`, { class: 'knowledge', visibility: 'ORGANIZATION' });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: ORG, urn: ORG } })).id;
  adminId = (await db.user.create({ data: { id: generateId(), handle: 'admin71' } })).id;
  aliceId = (await db.user.create({ data: { id: generateId(), handle: 'alice71' } })).id;
  carolId = (await db.user.create({ data: { id: generateId(), handle: 'carol71' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: aliceId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: carolId, role: 'CONTRIBUTOR' } });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('hadron-internal#71: one refusal for a memory address that is held', () => {
  for (const [door, attempt] of Object.entries(DOORS)) {
    for (const [kind, hold] of Object.entries(HOLDERS)) {
      it(`${door}, ${kind}: MEMORY_NAME_UNAVAILABLE, the full error`, async () => {
        const slug = `held-${generateId().slice(-6).toLowerCase()}`;
        const held = await hold(slug);
        const before = await db.memory.findMany({ select: { id: true, urn: true } });
        const r = await refusal(attempt(slug));
        expect(r).toEqual(EXPECTED);
        expect(JSON.stringify(r)).not.toContain(slug);
        expect(JSON.stringify(r)).not.toContain(ORG);
        // The holder is untouched: same row, same deletion state, same owner and class.
        expect(await db.memory.findUnique({ where: { urn: `${ORG}:${slug}` } })).toEqual(await db.memory.findUnique({ where: { id: held.id } }));
        expect(await db.memory.findUniqueOrThrow({ where: { id: held.id }, select: { deletedAt: true, userId: true, class: true } }))
          .toEqual({ deletedAt: held.deletedAt, userId: held.userId, class: held.class });
        // Nothing else was written: the only new rows are the ones the door's own setup made (clone and extract create their
        // source, rename its mover), each at a URN other than the held one, and the rename left its mover's URN as it was.
        const added = (await db.memory.findMany({ select: { id: true, urn: true } })).filter((m) => !before.some((b) => b.id === m.id));
        expect(added).toHaveLength(SETUP_ROWS[door as keyof typeof DOORS]);
        for (const m of added) expect(m.urn).not.toBe(`${ORG}:${slug}`);
        if (door === 'updateMemory') expect(added[0]!.urn).toMatch(new RegExp(`^${ORG}:mover-`));
      });
    }
  }

  it('the premise: the other member\'s private holder is unreadable to the caller', async () => {
    const m = await HOLDERS['another member\'s private memory']('premise');
    expect(await getAccessibleMemoryIds(as(adminId), m.id)).toEqual([]);
  });

  it('a CONTRIBUTOR creating a personal or private memory at a held slug gets the same refusal', async () => {
    await HOLDERS['another member\'s personal memory']('diary');
    await HOLDERS['another member\'s private memory']('notes');
    for (const [slug, memoryClass] of [['diary', 'personal'], ['notes', 'private']] as const) {
      const r = await refusal(M.createMemory({}, { orgRef: orgId, name: 'Diary', slug, memoryClass }, as(carolId)));
      expect(r).toEqual(EXPECTED);
    }
  });
});

describe('hadron-internal#71: a holder that commits after the door\'s pre-check', () => {
  /** Lets the door's pre-check read of `urn` see nothing, then commits the winner, so the insert meets it. */
  function raceAfterRead(urn: string) {
    const original = db.memory.findUnique.bind(db.memory);
    let fired = false;
    vi.spyOn(db.memory, 'findUnique').mockImplementation((async (args: { where?: { urn?: unknown } }) => {
      const r = await original(args as never);
      if (!fired && args?.where?.urn === urn) {
        fired = true;
        await holder(urn.slice(ORG.length + 1), { class: 'private', userId: aliceId });
      }
      return r;
    }) as never);
    return { reached: () => fired };
  }

  for (const door of ['createMemory', 'cloneMemory', 'extractParentNodeToMemory'] as const) {
    it(`${door}: the same refusal, and no second row`, async () => {
      const slug = `late-${door.toLowerCase()}`;
      const probe = raceAfterRead(`${ORG}:${slug}`);
      const r = await refusal(DOORS[door](slug));
      expect(probe.reached()).toBe(true);
      expect(r).toEqual(EXPECTED);
      expect(await db.memory.count({ where: { urn: `${ORG}:${slug}` } })).toBe(1);
    });
  }
});

describe('hadron-internal#71 (QACZ = A): a rename onto an address committed after the locked read', () => {
  it('updateMemory: the unique violation on the rename write answers the same refusal, and the memory keeps its URN', async () => {
    const m = await mover();
    const target = `${ORG}:late-rename`;
    let fired = false;
    // The rename reads the target under the memory's row lock; the holder commits from another connection right after
    // that read, so the rename's own UPDATE meets the unique index (a real P2002, not a stub).
    const racing = new Proxy(db, {
      get(t, key, recv) {
        if (key !== '$transaction') return Reflect.get(t, key, recv);
        return (fn: (tx: unknown) => unknown, ...rest: unknown[]) => (t.$transaction as any)((tx: any) => fn(new Proxy(tx, {
          get(tt, k, r) {
            if (k !== 'memory') return Reflect.get(tt, k, r);
            return new Proxy(tt.memory, {
              get(mm, mk, mr) {
                if (mk !== 'findUnique') return Reflect.get(mm, mk, mr);
                return async (a: any) => {
                  const found = await mm.findUnique(a);
                  if (!fired && a?.where?.urn === target) {
                    fired = true;
                    await holder('late-rename', { class: 'private', userId: aliceId });
                  }
                  return found;
                };
              },
            });
          },
        })), ...rest);
      },
    });
    const r = await refusal(M.updateMemory({}, { ref: m.id, urn: 'late-rename' }, { ...as(adminId), db: racing } as Context));
    expect(fired).toBe(true);
    expect(r).toEqual(EXPECTED);
    expect((await db.memory.findUniqueOrThrow({ where: { id: m.id } })).urn).toBe(m.urn);
    expect(await db.memory.count({ where: { urn: target } })).toBe(1);
  });
});

describe('hadron-internal#71 controls: what does not refuse', () => {
  it('a derived slug (no `slug`) still picks the next free one (cor:urn:010:01)', async () => {
    await HOLDERS['another member\'s private memory']('diary');
    const created = await M.createMemory({}, { orgRef: orgId, name: 'Diary', memoryClass: 'private' }, as(carolId));
    expect(created.urn).toBe(`${ORG}:diary-2`);
  });

  it('a deleted holder the caller may reclaim is still reclaimed, on every door', async () => {
    for (const door of Object.keys(DOORS) as (keyof typeof DOORS)[]) {
      const slug = `mine-${door.toLowerCase()}`;
      await holder(slug, { class: 'knowledge', visibility: 'ORGANIZATION', deletedAt: new Date() });
      const created = await DOORS[door](slug);
      expect(created.urn).toBe(`${ORG}:${slug}`);
    }
  });
});
