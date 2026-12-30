/**
 * amalit-server#9105 (QAJG = drop, Holger 2026-12-27; cor:dmo:150:04): an include tag written into a LITERAL node (a record, a
 * chat message, a page a run created: `isIncludeLiteralNode`) is only text, so the platform does not check it. A write whose
 * STORED result is literal skips `INVALID_INCLUDE`, `INCLUDE_TARGET_UNAVAILABLE` and `INCLUDE_CYCLE`, and the tags make no
 * derived edge. A page that is not literal keeps all three. Retyping is judged as the gate fixed it:
 *   - by a run: refused while the text holds a live tag (#9012, `runWriteIncludeTags9012.test.ts`; not repeated here);
 *   - by a person with new text in the same write: the result is not literal, so the tags the write adds or changes are checked;
 *   - by a person changing only the type or the run mark: not checked. Tags already stored are not checked again, and the
 *     answer to QAJG named this cost. The case is pinned below so that it is seen as intended.
 * Both person doors are driven: the GraphQL createNode / updateNode and the MCP amalit_create_node / amalit_update_node.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

vi.setConfig({ testTimeout: 30_000 });

let memoryId: string;
let memoryUrn: string;
let otherUrn: string;
let admin: { id: string };
const gql = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: [] });
const mcp = () => createTestableMcpServer({ workerCredential: null, userId: admin.id, roles: [], clientId: `user:${admin.id}` });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const urn = (loc: string) => `hrn:node:${memoryUrn}:${loc}`;
const row = (loc: string) => db.node.findFirstOrThrow({ where: { memoryId, loc, deletedAt: null } });
const edgesOf = (loc: string) => db.edge.findMany({ where: { source: { memoryId, loc }, governedKind: 'INCLUDE' }, include: { target: true } });

/** The code of a refusal, or 'SAVED'. */
type Outcome = 'SAVED' | 'INVALID_INCLUDE' | 'INCLUDE_TARGET_UNAVAILABLE' | 'INCLUDE_CYCLE' | string;
interface Door {
  name: string;
  create(loc: string, content: string, extra?: { nodeType?: string; data?: Record<string, unknown> }): Promise<Outcome>;
  update(loc: string, args: { content?: string; nodeType?: string; data?: Record<string, unknown> }): Promise<Outcome>;
}
const gqlCode = async (p: Promise<unknown>): Promise<Outcome> => {
  try { await p; return 'SAVED'; } catch (e: any) { return String(e.extensions?.code ?? e.message); }
};
const mcpCode = (text: string): Outcome => {
  const m = /\[(invalid_include|include_cycle|include_target_unavailable)\]/.exec(text);
  return m ? m[1].toUpperCase() : /refus|error|fail|\[[a-z_]+\]/i.test(text) ? `OTHER: ${text.slice(0, 160)}` : 'SAVED';
};
const doors: Door[] = [
  {
    name: 'GraphQL',
    create: (loc, content, x = {}) => gqlCode(M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc, abstract: loc, content, ...x } }, gql())),
    update: (loc, args) => gqlCode(M.updateNode(null, { input: { memoryRef: memoryId, loc, ...args } }, gql())),
  },
  {
    name: 'MCP',
    create: async (loc, content, x = {}) => mcpCode(await mcp().callToolText('amalit_create_node', { urn: urn(loc), name: loc, content, ...x })),
    update: async (loc, args) => mcpCode(await mcp().callToolText('amalit_update_node', { urn: urn(loc), ...args })),
  },
];

const UNREADABLE = '{{> missing:nowhere}}';
const MALFORMED = '{{> b nope}}';

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Lit Org', urn: 'lit9105.example' } });
  admin = await db.user.create({ data: { githubId: 910501, githubUsername: 'lit-admin', handle: 'lit-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const m = await M.createMemory(null, { orgRef: org.id, name: 'lit' }, gql());
  memoryId = m.id; memoryUrn = m.urn;
  await db.node.create({ data: { id: generateId(), memoryId, loc: 'b', name: 'b', content: 'B' } });
  // A node in a memory the writer cannot read: its tag is "unavailable" exactly like a missing one.
  const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other9105.example' } });
  const other = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'locked', urn: 'other9105.example:locked', organizationId: otherOrg.id } });
  await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'secret', name: 'secret', content: 'S' } });
  otherUrn = 'hrn:node:other9105.example:locked:secret';
});

describe.each(doors)('a write whose stored result is a literal node, through $name (#9105, QAJG = drop)', (door) => {
  it('a record with an unreadable, a missing-by-urn or a malformed tag is saved, not refused, and the text is stored as written', async () => {
    for (const [i, content] of [`see ${UNREADABLE}`, `see {{> ${otherUrn}}}`, `see ${MALFORMED}`].entries()) {
      expect(await door.create(`rec${i}`, content, { nodeType: 'record' })).toBe('SAVED');
      expect((await row(`rec${i}`)).content).toBe(content);
      expect(await edgesOf(`rec${i}`)).toEqual([]); // text, never followed: no derived edge
    }
  });

  it('a chat message with such a tag is saved', async () => {
    expect(await door.create('msg', `hi ${UNREADABLE}`, { nodeType: 'chat-message' })).toBe('SAVED');
    expect((await row('msg')).content).toBe(`hi ${UNREADABLE}`);
    expect(await edgesOf('msg')).toEqual([]);
  });

  it('a record that names itself is saved (the loop check goes too)', async () => {
    expect(await door.create('self', 'plain', { nodeType: 'record' })).toBe('SAVED');
    expect(await door.update('self', { content: 'me {{> self}}' })).toBe('SAVED');
    expect((await row('self')).content).toBe('me {{> self}}');
  });

  it('a page a run wrote (data.appRunId) takes an unreadable tag on a person\'s update', async () => {
    expect(await door.create('runpage', 'plain', { data: { appRunId: 'run-1' } })).toBe('SAVED');
    expect(await door.update('runpage', { content: `x ${UNREADABLE}` })).toBe('SAVED');
    expect((await row('runpage')).content).toBe(`x ${UNREADABLE}`);
  });

  it('a page retyped to a record with new text keeps the tag as text and loses the derived edge it had as a page', async () => {
    expect(await door.create('page', '{{> b}}')).toBe('SAVED');
    expect((await edgesOf('page')).map(e => e.target.loc)).toEqual(['b']);
    expect(await door.update('page', { nodeType: 'record', content: `{{> b}} ${UNREADABLE}` })).toBe('SAVED'); // new text, stored result literal
    expect((await row('page')).content).toBe(`{{> b}} ${UNREADABLE}`);
    expect(await edgesOf('page')).toEqual([]);
  });

  it('a page retyped to a literal with no new text loses its derived INCLUDE edges (a literal node makes no edge)', async () => {
    expect(await door.create('flip', '{{> b}}')).toBe('SAVED');
    expect((await edgesOf('flip')).map(e => e.target.loc)).toEqual(['b']);
    expect(await door.update('flip', { nodeType: 'record' })).toBe('SAVED');
    expect(await edgesOf('flip')).toEqual([]);
    const marked = await door.create('flip2', '{{> b}}');
    expect(marked).toBe('SAVED');
    expect(await door.update('flip2', { data: { appRunId: 'run-3' } })).toBe('SAVED');
    expect(await edgesOf('flip2')).toEqual([]);
  });

  describe('a page that is not literal keeps all three refusals (control)', () => {
    it('create: unreadable, malformed', async () => {
      expect(await door.create('p1', `x ${UNREADABLE}`)).toBe('INCLUDE_TARGET_UNAVAILABLE');
      expect(await door.create('p2', `x {{> ${otherUrn}}}`)).toBe('INCLUDE_TARGET_UNAVAILABLE');
      expect(await door.create('p3', `x ${MALFORMED}`)).toBe('INVALID_INCLUDE');
      expect(await db.node.count({ where: { memoryId, loc: { in: ['p1', 'p2', 'p3'] } } })).toBe(0);
    });
    it('update: unreadable, malformed, cycle', async () => {
      expect(await door.create('a', '{{> b}}')).toBe('SAVED');
      expect(await door.update('b', { content: '{{> a}}' })).toBe('INCLUDE_CYCLE');
      expect(await door.update('a', { content: `{{> b}} ${UNREADABLE}` })).toBe('INCLUDE_TARGET_UNAVAILABLE');
      expect(await door.update('a', { content: MALFORMED })).toBe('INVALID_INCLUDE');
      expect((await row('a')).content).toBe('{{> b}}');
    });
  });

  describe('retyping a literal node that holds a tag (QAJG condition 2)', () => {
    it('by a person with new text in the same write: the result is not literal, so a tag the write adds is checked', async () => {
      expect(await door.create('rt', 'plain', { nodeType: 'record' })).toBe('SAVED');
      expect(await door.update('rt', { nodeType: 'info', content: `now ${UNREADABLE}` })).toBe('INCLUDE_TARGET_UNAVAILABLE');
      expect(await door.update('rt', { nodeType: 'info', content: `now ${MALFORMED}` })).toBe('INVALID_INCLUDE');
      const r = await row('rt');
      expect([r.nodeType, r.content]).toEqual(['record', 'plain']);
      // a readable tag is fine, and the derived edge is made, because the stored result is a page now
      expect(await door.update('rt', { nodeType: 'info', content: 'now {{> b}}' })).toBe('SAVED');
      expect((await edgesOf('rt')).map(e => e.target.loc)).toEqual(['b']);
    });

    it('by a person changing only the type: not checked (a tag already stored is not checked again). Pinned as intended', async () => {
      expect(await door.create('keep', `kept ${UNREADABLE}`, { nodeType: 'record' })).toBe('SAVED');
      expect(await door.update('keep', { nodeType: 'info' })).toBe('SAVED');
      const r = await row('keep');
      expect([r.nodeType, r.content]).toEqual(['info', `kept ${UNREADABLE}`]);
    });

    it('by a person changing only the run mark: not checked. Pinned as intended', async () => {
      expect(await door.create('mark', `kept ${UNREADABLE}`, { data: { appRunId: 'run-2' } })).toBe('SAVED');
      expect(await door.update('mark', { data: {} })).toBe('SAVED');
      expect((await row('mark')).content).toBe(`kept ${UNREADABLE}`);
    });

    it('by a person with new text that keeps the stored tag and changes another: only the changed one is checked', async () => {
      expect(await door.create('mix', `old ${UNREADABLE}`, { nodeType: 'record' })).toBe('SAVED');
      expect(await door.update('mix', { nodeType: 'info', content: `old ${UNREADABLE} and {{> b}}` })).toBe('SAVED');
      expect(await door.update('mix', { content: `old ${UNREADABLE} and {{> missing:other}}` })).toBe('INCLUDE_TARGET_UNAVAILABLE');
    });
  });
});

describe('the other writers that call the include check after their write (#9105, BLIND F3)', () => {
  const create = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
    M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc, abstract: loc, content, ...extra } }, gql());

  it('searchReplaceInNodes: a replace that writes an unreadable tag into a record saves; into a page it is refused', async () => {
    await create('rrec', 'old', { nodeType: 'record' });
    await create('rpage', 'old');
    const replace = (loc: string) => gqlCode(M.searchReplaceInNodes({}, { input: { oldText: 'old', newText: UNREADABLE, nodeRefs: [`hrn:node:${memoryUrn}:${loc}`], fields: ['content'] } }, gql()));
    expect(await replace('rrec')).toBe('SAVED');
    expect((await row('rrec')).content).toBe(UNREADABLE);
    expect(await edgesOf('rrec')).toEqual([]);
    expect(await replace('rpage')).toBe('INCLUDE_TARGET_UNAVAILABLE');
    expect((await row('rpage')).content).toBe('old');
  });

  it('mergeNodes: folding text with an unreadable tag into a record saves; into a page it is refused', async () => {
    await create('msrc', `s ${UNREADABLE}`, { nodeType: 'record' });
    await create('mrec', 't', { nodeType: 'record' });
    await create('mpage', 't');
    const merge = async (target: string) => gqlCode(M.mergeNodes(null, { input: { source: (await row("msrc")).id, target: (await row(target)).id } }, gql()));
    expect(await merge('mrec')).toBe('SAVED');
    expect((await row('mrec')).content).toContain(UNREADABLE);
    expect(await merge('mpage')).toBe('INCLUDE_TARGET_UNAVAILABLE');
  });

  it('restoreNodeRevision: restoring text with an unreadable tag into a record saves', async () => {
    // the tag is in the OLD revision; the page-side refusal is the page control above, since a restore re-runs the same check
    await create('vrec', `v1 ${UNREADABLE}`, { nodeType: 'record' });
    await M.updateNode(null, { input: { memoryRef: memoryId, loc: 'vrec', content: 'v2' } }, gql());
    const node = await row('vrec');
    const old = (await db.nodeRevision.findMany({ where: { nodeId: node.id }, orderBy: { createdAt: 'asc' } }))[0];
    expect(await gqlCode(M.restoreNodeRevision(null, { nodeRevRef: old.id }, gql()))).toBe('SAVED');
    expect((await row('vrec')).content).toContain(UNREADABLE);
  });

  it('cloneMemory: a literal record that holds an unreadable tag is copied, not refused, and the copy derives no INCLUDE edge; a page that holds one still refuses (Eike P2)', async () => {
    await create('crec', `c ${UNREADABLE}`, { nodeType: 'record' });
    const copied = await gqlCode(M.cloneMemory(null, { ref: memoryId, targetUrn: 'hrn:mem:lit9105.example:copy' }, gql()));
    expect(copied).toBe('SAVED');
    const copy = await db.memory.findFirstOrThrow({ where: { urn: 'lit9105.example:copy' } });
    expect((await db.node.findFirstOrThrow({ where: { memoryId: copy.id, loc: 'crec' } })).content).toBe(`c ${UNREADABLE}`);
    expect(await db.edge.count({ where: { memoryId: copy.id, governedKind: 'INCLUDE' } })).toBe(0);
    // The page case (#9203 item 4): a page that holds an unreadable tag (stored directly: the writer would refuse it) still refuses the clone.
    await db.node.create({ data: { id: generateId(), memoryId, loc: 'cpage', name: 'cpage', content: `p ${UNREADABLE}` } });
    expect(await gqlCode(M.cloneMemory(null, { ref: memoryId, targetUrn: 'hrn:mem:lit9105.example:copy2' }, gql()))).toBe('INCLUDE_TARGET_UNAVAILABLE');
    expect(await db.memory.count({ where: { urn: 'lit9105.example:copy2' } }), 'a refused clone leaves no memory behind').toBe(0);
  });
});
