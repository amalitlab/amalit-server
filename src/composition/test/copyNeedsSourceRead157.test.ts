import { beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../generated/prisma/index.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import type { MembershipReads } from '../../modules/auth/lib/auth/liveMemberships.js';
import { readsInOwnRight } from '../../modules/core/lib/auth/ownRead.js';
import { canReadMemory } from '../../modules/core/mcp/access-control.js';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

// hadron-internal#157 (cor:acl:010:01, QUT = A): copying or merging a memory's content into another memory needs the
// caller's own read of the source. A whole-memory transfer is a separate door with its own rule (#7046).
const M = resolvers.Mutation as any;
const as = (id: string, client: PrismaClient = db): Context =>
  ({ db: client, userId: id, roles: ['ADMIN'], clientId: `github:${id}` }) as Context;

type Src = { memory: string; sec: string; urn: string };
let acme: string, beta: string;
const user: Record<string, string> = {};
let shared: Src, team: Src, open: Src;
let target: Src;

async function mkMemory(slug: string, org: string, data: Record<string, unknown> = {}): Promise<Src> {
  const memory = generateId();
  const urn = `${org === acme ? 'acme157' : 'beta157'}:${slug}`;
  await db.memory.create({ data: { id: memory, name: slug, urn, organizationId: org, class: 'knowledge', visibility: 'ORGANIZATION', ...data } as never });
  const sec = generateId();
  await db.node.createMany({ data: [
    { id: sec, memoryId: memory, loc: `${slug}-sec`, name: 'Sec', content: `${slug} body` },
    { id: generateId(), memoryId: memory, loc: `${slug}-sec:child`, name: 'Child', content: `${slug} child` },
    { id: generateId(), memoryId: memory, loc: `${slug}-other`, name: 'Other', content: `${slug} other` },
  ] });
  return { memory, sec, urn };
}

/** Everything a copy, a merge or a move could change. */
async function state() {
  return {
    memories: await db.memory.findMany({ select: { id: true, deletedAt: true, organizationId: true, class: true }, orderBy: { id: 'asc' } }),
    nodes: await db.node.findMany({ select: { id: true, memoryId: true, loc: true, content: true, deletedAt: true }, orderBy: { id: 'asc' } }),
    members: await db.memoryMember.count(),
  };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = async (urn: string) => (await db.organization.create({ data: { name: urn, urn } })).id;
  [acme, beta] = [await org('acme157'), await org('beta157')];
  let n = 0;
  // Every caller holds the platform role; they differ in what they hold in Acme. All are contributors of Beta.
  for (const [key, role] of [['pat', null], ['raj', 'ADMIN'], ['rita', 'READER']] as const) {
    const u = await db.user.create({ data: { githubId: 157000 + ++n, githubUsername: `${key}157`, handle: `${key}157`, roles: ['ADMIN'] } });
    user[key] = u.id;
    await db.orgMember.create({ data: { organizationId: beta, userId: u.id, role: 'CONTRIBUTOR' } });
    if (role) await db.orgMember.create({ data: { organizationId: acme, userId: u.id, role } });
  }
  const owner = await db.user.create({ data: { githubId: 157099, githubUsername: 'gina157', handle: 'gina157' } });
  user.gina = owner.id;
  shared = await mkMemory('shared', acme);
  team = await mkMemory('team', acme, { class: 'group', visibility: 'GROUP' });
  await db.memoryMember.create({ data: { memoryId: team.memory, userId: owner.id, role: 'owner' } });
  open = await mkMemory('open', acme, { visibility: 'PUBLIC' });
  target = await mkMemory('target', beta);
});

/** A client on which Rita's membership of the source organization ends after a door's first check and before its transaction. */
function endsBeforeTransaction(): { client: PrismaClient; ended: () => boolean } {
  let ended = false;
  const client = new Proxy(db, {
    get(real, prop) {
      const value = Reflect.get(real, prop, real);
      if (prop !== '$transaction') return typeof value === 'function' ? value.bind(real) : value;
      return async (...args: unknown[]) => {
        if (!ended) {
          ended = true;
          await db.orgMember.updateMany({ where: { organizationId: acme, userId: user.rita! }, data: { deletedAt: new Date() } });
        }
        return (value as (...a: unknown[]) => unknown).apply(real, args);
      };
    },
  }) as PrismaClient;
  return { client, ended: () => ended };
}

type Door = (ctx: Context, src: Src) => Promise<unknown>;
const TO = 'hrn:mem:beta157:copy';
const DOORS: Record<string, Door> = {
  cloneMemory: (ctx, s) => M.cloneMemory({}, { ref: s.memory, targetUrn: TO }, ctx),
  extractParentNodeToMemory: (ctx, s) => M.extractParentNodeToMemory({}, { parentRef: s.sec, targetUrn: TO }, ctx),
  'extractParentNodeToMemory, move': (ctx, s) => M.extractParentNodeToMemory({}, { parentRef: s.sec, targetUrn: TO, move: true }, ctx),
  mergeMemories: (ctx, s) => M.mergeMemories({}, { input: { source: s.memory, target: target.memory } }, ctx),
  'mergeMemories, source deleted': (ctx, s) => M.mergeMemories({}, { input: { source: s.memory, target: target.memory, deleteSourceMem: true } }, ctx),
  cloneNode: (ctx, s) => M.cloneNode({}, { sourceRef: s.sec, targetMemoryRef: target.memory }, ctx),
  moveNode: (ctx, s) => M.moveNode({}, { sourceRef: s.sec, targetMemoryRef: target.memory }, ctx),
  mergeNodes: (ctx, s) => M.mergeNodes({}, { input: { source: s.sec, target: target.sec } }, ctx),
  'mergeNodes, content only': (ctx, s) => M.mergeNodes({}, { input: { source: s.sec, target: target.sec, include: ['CONTENT'] } }, ctx),
};
const REFUSED = { extensions: { code: 'FORBIDDEN' }, message: expect.stringMatching(/your own right/) };

for (const [name, door] of Object.entries(DOORS)) {
  describe(name, () => {
    for (const [kind, src] of [['knowledge', () => shared], ['group', () => team]] as const) {
      it(`a ${kind} source the caller does not read in their own right: refused, nothing written`, async () => {
        const before = await state();
        await expect(door(as(user.pat!), src())).rejects.toMatchObject(REFUSED);
        expect(await state()).toEqual(before);
      });
    }

    it('an ADMIN of the source organization is unaffected', async () => {
      await expect(door(as(user.raj!), shared)).resolves.toBeTruthy();
    });
    it('a READER of the source organization reads it in their own right', async () => {
      await expect(door(as(user.rita!), shared)).resolves.toBeTruthy();
    });
    it('a member of a group source reads it in their own right', async () => {
      await db.memoryMember.create({ data: { memoryId: team.memory, userId: user.pat!, role: 'reader' } });
      await expect(door(as(user.pat!), team)).resolves.toBeTruthy();
    });
    it('a PUBLIC source is read by everyone', async () => {
      await expect(door(as(user.pat!), open)).resolves.toBeTruthy();
    });

    it('is asked again inside the transaction', async () => {
      const { client, ended } = endsBeforeTransaction();
      const before = await state();
      await expect(door(as(user.rita!, client), shared)).rejects.toMatchObject(REFUSED);
      expect(ended()).toBe(true);
      expect(await state()).toEqual(before);
    });
  });
}

describe('a copy inside the source organization', () => {
  it('a member who is not in the group cannot clone or extract it into a group of their own', async () => {
    await db.orgMember.create({ data: { organizationId: acme, userId: user.pat!, role: 'CONTRIBUTOR' } });
    const before = await state();
    await expect(M.cloneMemory({}, { ref: team.memory, targetUrn: 'hrn:mem:acme157:copy' }, as(user.pat!))).rejects.toMatchObject(REFUSED);
    await expect(M.extractParentNodeToMemory({}, { parentRef: team.sec, targetUrn: 'hrn:mem:acme157:copy' }, as(user.pat!))).rejects.toMatchObject(REFUSED);
    expect(await state()).toEqual(before);
  });
  it('an organization ADMIN clones a group memory by their own clone right, with or without the platform role', async () => {
    for (const [slug, roles] of [['copy1', ['ADMIN']], ['copy2', []]] as const) {
      const ctx = { ...as(user.raj!), roles: [...roles] } as Context;
      await expect(M.cloneMemory({}, { ref: team.memory, targetUrn: `hrn:mem:acme157:${slug}` }, ctx)).resolves.toBeTruthy();
    }
  });
});

describe('the other doors that carry content between memories', () => {
  it('planNodeMove answers as moveNode would', async () => {
    const plan = (who: string) => M.planNodeMove({}, { sourceRef: shared.sec, targetMemoryRef: target.memory }, as(user[who]!));
    await expect(plan('pat')).rejects.toMatchObject(REFUSED);
    await expect(plan('rita')).resolves.toBeTruthy();
  });

  it('a move, a clone and a merge inside one memory are not judged by this rule', async () => {
    const ctx = as(user.pat!);
    await expect(M.cloneNode({}, { sourceRef: shared.sec, targetUrn: 'hrn:node:acme157:shared:sec-copy' }, ctx)).resolves.toBeTruthy();
    await expect(M.moveNode({}, { sourceRef: shared.sec, targetUrn: 'hrn:node:acme157:shared:sec-moved' }, ctx)).resolves.toBeTruthy();
    const other = await db.node.findFirstOrThrow({ where: { memoryId: shared.memory, loc: 'shared-other' } });
    await expect(M.mergeNodes({}, { input: { source: other.id, target: shared.sec } }, ctx)).resolves.toBeTruthy();
  });

  it('restoreNodeRevision: a revision kept from another memory needs the read of that memory', async () => {
    // Raj moves the node to Beta, which records a revision that belongs to the memory it left.
    await M.moveNode({}, { sourceRef: shared.sec, targetMemoryRef: target.memory }, as(user.raj!));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: shared.sec, memoryId: shared.memory } });
    await db.node.update({ where: { id: shared.sec }, data: { content: 'edited in Beta' } });
    const before = await state();
    await expect(M.restoreNodeRevision({}, { nodeRevRef: rev.id }, as(user.pat!))).rejects.toMatchObject(REFUSED);
    expect(await state()).toEqual(before);
    const { client, ended } = endsBeforeTransaction();
    await expect(M.restoreNodeRevision({}, { nodeRevRef: rev.id }, as(user.rita!, client))).rejects.toMatchObject(REFUSED);
    expect(ended()).toBe(true);
    expect(await state()).toEqual(before);
    await expect(M.restoreNodeRevision({}, { nodeRevRef: rev.id }, as(user.raj!))).resolves.toBeTruthy();
  });

  it('createAssetReferenceNode: a file of another memory is named only by a caller who reads that memory', async () => {
    const asset = await db.asset.create({ data: {
      id: generateId(), memoryId: shared.memory, storageKey: `k-${generateId()}`,
      filename: 'plan.pdf', mimeType: 'application/pdf', sizeBytes: 3, scanStatus: 'CLEAN',
    } });
    const refer = (who: string, loc: string) => M.createAssetReferenceNode({}, { input: { assetRef: asset.id, nodeUrn: `hrn:node:beta157:target:${loc}` } }, as(user[who]!));
    const before = await state();
    await expect(refer('pat', 'file-a')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await state()).toEqual(before);
    await expect(refer('rita', 'file-b')).resolves.toBeTruthy();
  });

  it('hadron_move_node refuses as moveNode does, and moves for a caller with their own read', async () => {
    const server = (id: string) => createTestableMcpServer({ userId: id, roles: ['ADMIN'], clientId: `user:${id}` } as AuthContext, { sessionId: `m157-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
    const call = async (id: string) => JSON.stringify(await (server(id) as any).callTool('hadron_move_node', {
      urn: 'hrn:node:acme157:shared:shared-sec', targetUrn: 'hrn:node:beta157:target:arrived',
    }));
    const before = await state();
    expect(await call(user.pat!)).toMatch(/your own right/);
    expect(await state()).toEqual(before);
    await call(user.rita!);
    expect(await db.node.findUniqueOrThrow({ where: { id: shared.sec } })).toMatchObject({ memoryId: target.memory, loc: 'arrived' });
  });
});

describe('readsInOwnRight, the rule itself', () => {
  it('leaves a caller without the platform role to the gates of the door', async () => {
    const plain = { ...as(user.pat!), roles: [] };
    expect(await canReadMemory(db, plain, team.memory)).toBe(false);
    expect(await readsInOwnRight(db, plain, team.memory)).toBe(true);
    expect(await readsInOwnRight(db, as(user.pat!), team.memory)).toBe(false);
  });

  it('leaves a personal memory to the gates of the door, also when its owner has another App selected', async () => {
    const agent = await db.agent.create({ data: { id: generateId(), name: 'Own', urn: 'acme157:own-agent', organizationId: acme } });
    const own = await mkMemory('own', acme, { class: 'personal', visibility: null, userId: user.pat!, userMemoryOfAgentId: agent.id });
    const inAnotherApp = { ...as(user.pat!), appId: generateId() } as Context;
    // The shared read gate judges the selected App as well, which the doors do not ask of the owner.
    expect(await canReadMemory(db, { ...inAnotherApp, roles: [] }, own.memory)).toBe(false);
    expect(await readsInOwnRight(db, inAnotherApp, own.memory)).toBe(true);
  });

  it('neither uses nor fills a memo of the request', async () => {
    const membershipReadsCache: MembershipReads = new Map();
    const ctx = { ...as(user.rita!), membershipReadsCache };
    // The same read on the request's own context fills it, so an empty memo below means it was not asked.
    await canReadMemory(db, { ...ctx, roles: [] }, shared.memory);
    expect(membershipReadsCache.size).toBeGreaterThan(0);
    membershipReadsCache.clear();
    expect(await readsInOwnRight(db, ctx, shared.memory)).toBe(true);
    expect(membershipReadsCache.size).toBe(0);
  });
});
