/**
 * The root text of a resolved read is loaded text (hadron-internal#42): it is charged against the loaded limit
 * before its tags are located, as every text an include loads already is. A text with no template syntax is served
 * as stored and never charged. Only the resolved read is refused: the stored text stays reachable through the raw
 * read, `nodeBatch`'s default, the restore export, and can be edited down or deleted (cor:dmo:150:03, cor:dmo:060:19).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { coreTypeResolvers } from '../../modules/core/api/graphql/schema/resolvers.types.js';
import { compileTemplate } from '../../modules/core/lib/includes/template.js';
import { spliceIncludes } from '../../modules/core/lib/includes/spliceIncludes.js';
import {
  CONTENT_RESOLUTION_LIMIT_EXCEEDED, ContentResolutionLimitError, DEFAULT_RESOLUTION_LIMITS, ResolutionBudget,
  setResolutionLimits, utf8Bytes, type ResolutionLimits,
} from '../../modules/core/lib/includes/resolutionBudget.js';

let memoryId: string;
let reader: { id: string };
const ctx = (): Context => ({ db, userId: reader.id, roles: [], workerCredential: null });
const mk = (loc: string, content: string | null) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content } });

/** Resolve `loc` as the reader, under `limits`: its content, or the refusal's limit. */
async function readUnder(loc: string, limits: Partial<ResolutionLimits> | null) {
  setResolutionLimits(limits ? { limits } : null);
  try {
    const n = await resolvers.Query.node(null, { ref: loc, memoryRef: memoryId }, ctx());
    const content = await coreTypeResolvers.Node.content(n!, {}, ctx());
    return { content, limit: null as string | null };
  } catch (e) {
    if (e instanceof ContentResolutionLimitError) {
      expect(e.extensions.code).toBe(CONTENT_RESOLUTION_LIMIT_EXCEEDED);
      return { content: null, limit: e.limit as string };
    }
    throw e;
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Rc Org', urn: 'rc.example' } });
  reader = await db.user.create({ data: { githubUsername: 'rc-reader', handle: 'rc-reader', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'ADMIN' } });
  const m = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'rc' }, ctx());
  memoryId = m.id;
});
afterEach(() => setResolutionLimits(null));

describe('the root text counts as loaded text', () => {
  it('a template root over the loaded limit is refused as loaded, before its tags are counted', async () => {
    await mk('t', 'y');
    await mk('p', '{{> t}}'.repeat(3)); // 21 bytes, more tags than the one expansion allowed
    expect(await readUnder('p', { maxLoadedBytes: 20, maxExpansions: 1 })).toEqual({ content: null, limit: 'loaded' });
  });

  it('at the limit the root and its target fit; one byte under refuses', async () => {
    await mk('t', 'y');
    await mk('p', 'v={{> t}}'); // the root (9) and the target (1)
    expect(await readUnder('p', { maxLoadedBytes: 10 })).toEqual({ content: 'v=y', limit: null });
    expect(await readUnder('p', { maxLoadedBytes: 9 })).toEqual({ content: null, limit: 'loaded' });
  });

  it('a root with variables and no include is charged too', async () => {
    const root = '{{#no}}' + 'x'.repeat(40) + '{{/no}}'; // 54 bytes, renders empty
    await mk('v', root);
    expect(await readUnder('v', { maxLoadedBytes: 54 })).toEqual({ content: '', limit: null });
    expect(await readUnder('v', { maxLoadedBytes: 53 })).toEqual({ content: null, limit: 'loaded' });
  });

  // Passes on main by design (#8680); a mutant shows it red: the loaded charge in ResolutionBudget.chargeLoaded
  // counting text.length instead of utf8Bytes(text), or spliceIncludes charging the root by its character count.
  it('the root is charged in UTF-8 bytes, not characters: a multibyte root at the loaded boundary', async () => {
    const root = '{{#no}}' + 'é€😀'.repeat(5) + '{{/no}}'; // 34 UTF-16 units, 59 bytes (2 + 3 + 4 per repeat)
    expect(root.length).toBe(34);
    expect(utf8Bytes(root)).toBe(59);
    await mk('m', root);
    expect(await readUnder('m', { maxLoadedBytes: 59 })).toEqual({ content: '', limit: null });
    expect(await readUnder('m', { maxLoadedBytes: 58 })).toEqual({ content: null, limit: 'loaded' });
  });

  it('a root with no template syntax is served as stored and never charged', async () => {
    await mk('s', 'x'.repeat(50));
    expect(await readUnder('s', { maxLoadedBytes: 10 })).toEqual({ content: 'x'.repeat(50), limit: null });
  });

  it('a chat or run render (compileTemplate) charges its template the same way and returns no partial text', async () => {
    const root = '{{#no}}' + 'x'.repeat(40) + '{{/no}}';
    const compile = (maxLoadedBytes: number) => compileTemplate(
      root, {}, memoryId, db, {}, undefined, { budget: new ResolutionBudget({ maxLoadedBytes }) });
    expect(await compile(54)).toBe('');
    const refused = await compile(53).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(ContentResolutionLimitError);
    expect((refused as ContentResolutionLimitError).limit).toBe('loaded');
  });

  // Passes on main by design (#8680); a mutant shows it red: the render in compileTemplate charging the root
  // again (budget.chargeLoaded(content) before renderBudgeted).
  it('compileTemplate charges the root once across the splice and the render, not again in the render', async () => {
    const root = 'a{{#no}}' + 'x'.repeat(40) + '{{/no}}b'; // 56 bytes; charged twice it would need 112
    const budget = new ResolutionBudget({ maxLoadedBytes: utf8Bytes(root) });
    expect(await compileTemplate(root, {}, memoryId, db, {}, undefined, { budget })).toBe('ab');
  });

  // Passes on main by design (#8680); a mutant shows it red: spliceIncludes declared without async, so its root
  // charge throws synchronously.
  it('spliceIncludes refuses by rejecting its promise, never by throwing synchronously', async () => {
    const root = '{{> t}}';
    let pending: Promise<string> | undefined;
    expect(() => {
      pending = spliceIncludes(db, {}, root, { memoryId }, { budget: new ResolutionBudget({ maxLoadedBytes: 1 }) });
    }).not.toThrow();
    const refused = await pending!.then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(ContentResolutionLimitError);
    expect((refused as ContentResolutionLimitError).limit).toBe('loaded');
  });
});

describe('a template root over the default loaded limit: only the resolved read is refused', () => {
  // One byte of literal text over the default loaded limit, whatever that default is.
  const stored = '{{#no}}' + 'x'.repeat(DEFAULT_RESOLUTION_LIMITS.maxLoadedBytes - 13) + '{{/no}}';
  /** `text` is the stored text: compared by length and both ends, so a failure prints what differs, not `false`. */
  const expectStored = (text: string | null) => {
    expect(text).not.toBeNull();
    if (text === null) return;
    expect(text.length).toBe(stored.length);
    expect(text.slice(0, 32)).toBe(stored.slice(0, 32));
    expect(text.slice(-32)).toBe(stored.slice(-32));
  };

  it('the stored text is one byte over the default loaded limit', () => {
    expect(utf8Bytes(stored)).toBe(DEFAULT_RESOLUTION_LIMITS.maxLoadedBytes + 1);
  });

  it('the resolved read is refused as loaded and serves no text', async () => {
    await mk('big', stored);
    expect(await readUnder('big', null)).toEqual({ content: null, limit: 'loaded' });
  });

  it('the raw read, nodeBatch by default and the restore export return the stored text', async () => {
    const n = await mk('big', stored);
    const node = await resolvers.Query.node(null, { ref: 'big', memoryRef: memoryId }, ctx());
    expectStored(await coreTypeResolvers.Node.content(node!, { raw: true }, ctx()));
    const batch = await resolvers.Query.nodeBatch(null, { refs: [n.id] }, ctx());
    expect(batch.nodes).toHaveLength(1);
    // nodeBatch types its rows as unknown; this is the row type Node.content declares.
    const row = batch.nodes[0] as Parameters<typeof coreTypeResolvers.Node.content>[0];
    expectStored(await coreTypeResolvers.Node.content(row, {}, ctx()));
    const exported = (await resolvers.Query.nodeExport({}, { ref: n.id }, ctx())).data as string;
    const at = exported.indexOf(stored.slice(0, 32));
    expect(at).toBeGreaterThanOrEqual(0);
    expectStored(exported.slice(at, at + stored.length));
  });

  it('it can be edited down, then reads resolved, and it can be deleted', async () => {
    const n = await mk('big', stored);
    await resolvers.Mutation.updateNode(null, { input: { ref: n.id, content: 'small {{#no}}gone{{/no}}' } }, ctx());
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).content).toBe('small {{#no}}gone{{/no}}');
    expect(await readUnder('big', null)).toEqual({ content: 'small ', limit: null });
    const other = await mk('big2', stored);
    expect(await resolvers.Mutation.deleteNode(null, { nodeRef: other.id }, ctx())).toBe(true);
    expect((await db.node.findUniqueOrThrow({ where: { id: other.id } })).deletedAt).not.toBeNull();
    expect(await resolvers.Query.node(null, { ref: 'big2', memoryRef: memoryId }, ctx())).toBeNull();
  });
});
