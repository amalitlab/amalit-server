/**
 * #7902 (follow-ups of #7868 and #8073): four gates of core's MCP tools that no test killed, each moved verbatim from the
 * composition. Every pin below was checked against its mutant (named in each test and in the pull request).
 *
 * 1. `amalit_list_memories` folds in the caller's own personal/private memories only through `canReadMemory`
 *    (`core/mcp/memoryListTools.ts`): a personal memory of another App must not be listed while this App is active.
 * 2. `amalit_find_nodes` passes `canReadMemory` to `inheritedEdges` for an inherited hit (`core/mcp/nodeFindTools.ts`):
 *    an inherited node's edge whose far end is in a memory the reader cannot read must not be shown.
 * 3. `amalit_move_node` refuses a source memory the caller may write but not read (`isWriteBeyondRead`, #2206 (B),
 *    `core/mcp/nodeDeleteMoveTools.ts`), before any authority is locked, and moves nothing.
 * 4. `amalit_list_memories` with no registered context kind (the missing owner kind) is a fault, never a scope line that
 *    names the App by its id (`core/mcp/memoryListTools.ts`).
 * 5. (#8164 item 4) `amalit_move_node`'s in-transaction `isWriteBeyondRead`, which pin 3's preflight refusal hides: a read
 *    a read revoked during the definition-authority wait.
 *
 * Pin 3 needs a caller who writes an Agent's instructions without reading them, which no rule grants today: the
 * access-rules record is swapped in `core`'s register (no module is mocked), as `resolvers.updateNodes6972.test.ts` does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppMember } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { canReadMemory, canWriteToMemory } from '../../modules/core/mcp/access-control.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const userAuth = (userId: string, extra: Partial<AuthContext> = {}): AuthContext => ({ workerCredential: null, userId, roles: ['READER'], clientId: `user:${userId}`, ...extra });
const mcp = (auth: AuthContext) => createTestableMcpServer(auth);

beforeEach(async () => { await cleanDb(db); });

describe('#7902 1: amalit_list_memories lists the caller\'s own personal memories only where canReadMemory reads them', () => {
  it('a personal memory of App A is not listed while App B is active; it is with no App selected', async () => {
    // Mutant: drop `if (!(await canReadMemory(db, auth, id))) return;` in the owned fold of memoryListTools.ts: red.
    const owner = await db.user.create({ data: { handle: `lm7902-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } });
    const agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: `${owner.handle}:agent`, ownerUserId: owner.id } });
    const appA = await db.app.create({ data: { id: generateId(), name: 'a', urn: `${owner.handle}:app-a`, ownerUserId: owner.id } });
    const appB = await db.app.create({ data: { id: generateId(), name: 'b', urn: `${owner.handle}:app-b`, ownerUserId: owner.id } });
    await db.appAgent.create({ data: { appId: appA.id, agentId: agent.id } });
    await createDbAppMember(db, appB.id, owner.id, 'member');
    const own = await M.createMemoryInApp(null, { appRef: appA.id, agentRef: agent.id, memoryClass: 'personal' }, { workerCredential: null, db, userId: owner.id, roles: [] } as Context);
    // The gate this pins: the row is App A's, so it is not readable with App B active.
    expect(await canReadMemory(db, userAuth(owner.id, { appId: appB.id }), own.id)).toBe(false);
    expect(await canReadMemory(db, userAuth(owner.id), own.id)).toBe(true);

    expect(await mcp(userAuth(owner.id, { appId: appB.id })).callToolText('amalit_list_memories', {})).not.toContain(own.urn);
    expect(await mcp(userAuth(owner.id)).callToolText('amalit_list_memories', {})).toContain(own.urn);
  });
});

describe('#7902 2: amalit_find_nodes shows an inherited hit\'s edge only where the reader reads its far end', () => {
  it('the edge into another organization\'s memory is hidden; the edge into the reader\'s own org is shown', async () => {
    // Mutant: `canReadMemory: () => Promise.resolve(true)` in nodeFindTools.ts's inheritedEdges call: red.
    const n = generateId().slice(-8).toLowerCase();
    const org = await db.organization.create({ data: { name: 'Find', urn: `find7902-${n}.example` } });
    const elsewhere = await db.organization.create({ data: { name: 'Else', urn: `else7902-${n}.example` } });
    const reader = (await db.user.create({ data: { handle: `find7902-${n}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    const agent = async (slug: string, base?: { id: string }) => {
      const memUrn = `${org.urn}:${slug}-system`;
      const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: memUrn } });
      const a = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: base?.id ?? null } });
      return { id: a.id, mem: mem.id, memUrn };
    };
    const engineer = await agent('engineer');
    const backend = await agent('backend-engineer', engineer);
    const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: backend.id } });
    await createDbAppMember(db, app.id, reader, 'member');

    const hidden = await db.memory.create({ data: { class: 'knowledge', organizationId: elsewhere.id, name: 'hidden', urn: `${elsewhere.urn}:hidden`, visibility: 'ORGANIZATION' } });
    const shown = await db.memory.create({ data: { class: 'knowledge', organizationId: org.id, name: 'shown', urn: `${org.urn}:shown`, visibility: 'ORGANIZATION' } });
    const node = async (memoryId: string, loc: string) => (await db.node.create({ data: { memoryId, loc, name: loc, content: `${loc} body` } })).id;
    const source = await node(engineer.mem, 'tasks:inherited7902');
    const far = await node(hidden.id, 'far-hidden');
    const near = await node(shown.id, 'far-shown');
    await db.edge.create({ data: { memoryId: engineer.mem, sourceId: source, targetId: far, name: 'to-hidden', loc: 'tasks:inherited7902:to-hidden' } });
    await db.edge.create({ data: { memoryId: engineer.mem, sourceId: source, targetId: near, name: 'to-shown', loc: 'tasks:inherited7902:to-shown' } });
    expect(await canReadMemory(db, userAuth(reader), hidden.id)).toBe(false);
    expect(await canReadMemory(db, userAuth(reader), shown.id)).toBe(true);

    const out = await mcp(userAuth(reader)).callToolText('amalit_find_nodes', { query: '*', memoryUrn: `hrn:mem:${backend.memUrn}`, brief: true });
    const hit = out.split('\n\n').find((block) => block.includes('tasks:inherited7902'));
    expect(hit, out).toContain('Inherited from');
    expect(hit).toContain('far-shown');
    expect(hit).not.toContain('far-hidden');
    expect(hit).not.toContain(hidden.urn);
  });
});

describe('#7902 3: amalit_move_node refuses a source memory the caller writes but does not read', () => {
  let restore: (() => void) | null = null;
  let definitionAsks: number;
  afterEach(() => { restore?.(); restore = null; });

  it('answers "Source memory not found.", asks no authority lock and moves nothing', async () => {
    // Mutants (pull request): `isWriteBeyondRead` answering false turns this red (the node moves); dropping only the
    // preflight `isWriteBeyondRead` turns it red on the lock ask (the in-transaction check still refuses, after the lock).
    const n = generateId().slice(-8).toLowerCase();
    const owner = await db.user.create({ data: { handle: `mvown7902-${n}`, roles: ['READER'] } });
    const writer = await db.user.create({ data: { handle: `mvwri7902-${n}`, roles: ['READER'] } });
    const system = await db.memory.create({ data: { class: 'system', ownerUserId: owner.id, name: 'instructions', urn: `${owner.handle}:agent-system` } });
    await db.agent.create({ data: { id: generateId(), name: 'agent', urn: `${owner.handle}:agent`, ownerUserId: owner.id, systemMemoryId: system.id } });
    const dest = await db.memory.create({ data: { class: 'personal', userId: writer.id, ownerUserId: writer.id, name: 'mine', urn: `${writer.handle}:mine` } });
    const moved = await db.node.create({ data: { memoryId: system.id, loc: 'secret', name: 'secret', content: 'instructions7902' } });

    const was = coreNeeds.use('memoryAccessRules');
    const rules = was();
    definitionAsks = 0;
    coreNeeds.provide('memoryAccessRules', 'platform', () => ({
      ...rules,
      // The caller manages this one definition (the write door), while the read map stays the real one (no read).
      definitionManagers: { ...rules.definitionManagers, manages: async (ask) => ask.memoryId === system.id || rules.definitionManagers.manages(ask) },
      writeAuthorityLocks: { ...rules.writeAuthorityLocks, definition: (ask) => { definitionAsks += 1; return rules.writeAuthorityLocks.definition(ask); } },
    }));
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
    expect(await canWriteToMemory(db, userAuth(writer.id), system.id)).toBe(true);
    expect(await canReadMemory(db, userAuth(writer.id), system.id)).toBe(false);

    const result = await mcp(userAuth(writer.id)).callTool('amalit_move_node', { urn: `hrn:node:${system.urn}:secret`, targetUrn: `hrn:node:${dest.urn}:taken` });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Source memory not found.' }] });
    expect(definitionAsks).toBe(0);
    expect(await db.node.findUnique({ where: { id: moved.id }, select: { memoryId: true, loc: true, deletedAt: true } })).toEqual({ memoryId: system.id, loc: 'secret', deletedAt: null });
    expect(await db.node.count({ where: { memoryId: dest.id } })).toBe(0);
  });
});

describe('#8164 item 4: amalit_move_node judges the source again inside the transaction, after the definition-authority wait', () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  it('a caller who reads and writes the source at the preflight and loses the read during the wait is refused, and nothing moves', async () => {
    // Mutant: drop `if (await isWriteBeyondRead(tx as never, attemptAuth, fromMemory.id)) throw new MoveSourceBeyondReadError();`
    // in the transaction of nodeDeleteMoveTools.ts: red (the node moves). Dropping only the preflight check (pin 3's mutant) stays
    // green here, because the preflight passes this caller: the read is lost after it.
    //
    // The wait is `writeAuthorityLocks.definition`, the first statement of the transaction. The wrapper below revokes the
    // caller's read there, before the lock call continues, which is a read revocation landing during the wait. No real arm
    // lets a non-owner read a user-owned Agent's instructions, so the read is the one non-owner arm of the point gate
    // (`personOwnedAppIdMembers.isMember`, swapped for a flag the wrapper clears); the write door (`definitionManagers.manages`,
    // swapped to answer true, as in pin 3) stays open, which is the write-without-read the guard exists for.
    const n = generateId().slice(-8).toLowerCase();
    const owner = await db.user.create({ data: { handle: `mvown8164-${n}`, roles: ['READER'] } });
    const writer = await db.user.create({ data: { handle: `mvwri8164-${n}`, roles: ['READER'] } });
    const system = await db.memory.create({ data: { class: 'system', ownerUserId: owner.id, name: 'instructions', urn: `${owner.handle}:agent-system` } });
    await db.agent.create({ data: { id: generateId(), name: 'agent', urn: `${owner.handle}:agent`, ownerUserId: owner.id, systemMemoryId: system.id } });
    const dest = await db.memory.create({ data: { class: 'personal', userId: writer.id, ownerUserId: writer.id, name: 'mine', urn: `${writer.handle}:mine` } });
    const moved = await db.node.create({ data: { memoryId: system.id, loc: 'secret', name: 'secret', content: 'instructions8164' } });

    const was = coreNeeds.use('memoryAccessRules');
    const rules = was();
    let reads = true;
    let waits = 0;
    coreNeeds.provide('memoryAccessRules', 'platform', () => ({
      ...rules,
      definitionManagers: { ...rules.definitionManagers, manages: async (ask) => ask.memoryId === system.id || rules.definitionManagers.manages(ask) },
      personOwnedAppIdMembers: { ...rules.personOwnedAppIdMembers, isMember: async (ask) => (ask.row.id === system.id ? reads : rules.personOwnedAppIdMembers.isMember(ask)) },
      writeAuthorityLocks: {
        ...rules.writeAuthorityLocks,
        definition: (ask) => { waits += 1; reads = false; return rules.writeAuthorityLocks.definition(ask); },
      },
    }));
    restore = () => coreNeeds.provide('memoryAccessRules', 'platform', was);
    // What the preflight sees: the caller writes and reads the source.
    expect(await canWriteToMemory(db, userAuth(writer.id), system.id)).toBe(true);
    expect(await canReadMemory(db, userAuth(writer.id), system.id)).toBe(true);

    const result = await mcp(userAuth(writer.id)).callTool('amalit_move_node', { urn: `hrn:node:${system.urn}:secret`, targetUrn: `hrn:node:${dest.urn}:taken` });
    expect(waits).toBe(1);
    expect(reads).toBe(false);
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Source memory not found.' }] });
    expect(await db.node.findUnique({ where: { id: moved.id }, select: { memoryId: true, loc: true, deletedAt: true } })).toEqual({ memoryId: system.id, loc: 'secret', deletedAt: null });
    expect(await db.node.count({ where: { memoryId: dest.id } })).toBe(0);
  });
});

describe('#7902 4: amalit_list_memories with no registered context kind is a fault, not a line naming the App by id', () => {
  const ownerKinds = coreNeeds.each('ownerKinds')[0]!;
  afterEach(() => { coreNeeds.provide('ownerKinds', 'platform', ownerKinds); });

  it('refuses as an error and never prints the App id; with the kind registered it names the App by URN', async () => {
    const owner = await db.user.create({ data: { handle: `ok7902-${generateId().slice(-6).toLowerCase()}`, roles: ['READER'] } });
    const app = await db.app.create({ data: { id: generateId(), name: 'a', urn: `${owner.handle}:app`, ownerUserId: owner.id } });
    await createDbAppMember(db, app.id, owner.id, 'member');
    const auth = userAuth(owner.id, { appId: app.id });
    expect(await mcp(auth).callToolText('amalit_list_memories', {})).toContain(`hrn:app:${app.urn}`);

    coreNeeds.provide('ownerKinds', 'platform', () => ownerKinds().filter((k) => k.column !== 'appId'));
    const result = await mcp(auth).callTool('amalit_list_memories', {}) as { isError?: boolean; content: Array<{ text: string }> };
    // Before #7902 the scope line printed `active App <id>` here and the call succeeded (the mutant: main's `?.` fallback).
    expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: 'INTERNAL_SERVER_ERROR' } } });
    expect(JSON.stringify(result)).not.toContain(app.id);
  });
});
