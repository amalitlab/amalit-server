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
import { compileTemplate } from '../../modules/core/lib/includes/template.js';
import {
  CONTENT_RESOLUTION_LIMIT_EXCEEDED, ContentResolutionLimitError, ResolutionBudget, setResolutionLimits,
  type ResolutionLimits,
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
    const n = await resolvers.Query.node(null, { ref: loc, memoryId } as never, ctx());
    const content = (await (resolvers as any).Node.content(n, {}, ctx(), {})) as string;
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
  reader = await db.user.create({ data: { githubId: 404142, githubUsername: 'rc-reader', handle: 'rc-reader', roles: [] } });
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
});

describe('a template root over the default loaded limit: only the resolved read is refused', () => {
  const stored = '{{#no}}' + 'x'.repeat(4 * 1024 * 1024) + '{{/no}}';

  it('the resolved read is refused as loaded and serves no text', async () => {
    await mk('big', stored);
    expect(await readUnder('big', null)).toEqual({ content: null, limit: 'loaded' });
  });

  it('the raw read, nodeBatch by default and the restore export return the stored text', async () => {
    const n = await mk('big', stored);
    const node = await resolvers.Query.node(null, { ref: 'big', memoryId } as never, ctx());
    expect(await (resolvers as any).Node.content(node, { raw: true }, ctx(), {}) === stored).toBe(true);
    const batch = await resolvers.Query.nodeBatch(null, { refs: [n.id] }, ctx());
    expect(batch.nodes).toHaveLength(1);
    expect(await (resolvers as any).Node.content(batch.nodes[0], {}, ctx(), {}) === stored).toBe(true);
    const exported = (await resolvers.Query.nodeExport({}, { ref: n.id }, ctx())).data as string;
    expect(exported.includes(stored)).toBe(true);
  });

  it('it can be edited down, then reads resolved, and it can be deleted', async () => {
    const n = await mk('big', stored);
    await resolvers.Mutation.updateNode(null, { input: { ref: n.id, content: 'small {{#no}}gone{{/no}}' } }, ctx());
    expect(await readUnder('big', null)).toEqual({ content: 'small ', limit: null });
    const other = await mk('big2', stored);
    expect(await resolvers.Mutation.deleteNode(null, { nodeRef: other.id }, ctx())).toBe(true);
  });
});
