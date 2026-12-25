/**
 * #6385 (cor:api:050:01, :03) — a global-search term is a literal substring: `_`, `%` and `\` match themselves. Prisma
 * compiles `contains`/`startsWith`/`endsWith`/insensitive `equals` to LIKE/ILIKE without escaping, so an unescaped `my_app`
 * matched `myXapp` in SQL; those rows took the 200 capped candidate slots (PER_ENTITY_CAP) and hid the true one.
 * Every pin creates more look-alike rows than the cap BEFORE the true row, so table order favours the look-alikes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { globalSearch } from './index.js';
import { ALL_FIELDS, type SearchEntityType, type SearchPrincipal } from './types.js';

let principal: SearchPrincipal;
let memoryId: string;
let hiddenMemoryId: string;

const nodes = (query: string) =>
  globalSearch(db, { query, fields: [...ALL_FIELDS], entityTypes: ['node'] as SearchEntityType[], limit: 50 }, principal);

const crowd = (names: (i: number) => string) =>
  db.node.createMany({ data: Array.from({ length: 230 }, (_, i) => ({
    id: generateId(), memoryId, loc: `crowd:${i}`, name: names(i),
  })) });
const target = (loc: string, name: string, memory = memoryId) =>
  db.node.create({ data: { id: generateId(), memoryId: memory, loc, name } });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Lit Org', urn: 's-org.com' } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other-org.com' } });
  const viewer = await db.user.create({ data: { id: generateId(), handle: `gs6385-${generateId().slice(-6)}` } });
  memoryId = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 's-org.com:kb', name: 'KB', class: 'knowledge' } })).id;
  hiddenMemoryId = (await db.memory.create({ data: { id: generateId(), organizationId: other.id, urn: 'other-org.com:vault', name: 'Vault', class: 'knowledge' } })).id;
  principal = {
    viewerUserId: viewer.id,
    isPlatformAdmin: false,
    accessibleMemoryIds: [memoryId],
    orgIds: [org.id],
    viewerOrgIds: [org.id],
  };
});

describe('#6385: a term matches literally past a capped crowd of wildcard look-alikes', () => {
  it('`_`: my_app finds "my_app thing", not the myXapp crowd', async () => {
    await crowd((i) => `myXapp ${i}`);
    const t = await target('misc:one', 'my_app thing');
    const r = await nodes('my_app');
    expect(r.hits.map((h) => h.id)).toEqual([t.id]);
    expect(r.total).toBe(1);
  });

  it('`%`: 100% finds the title holding a literal 100%, not every title holding 100', async () => {
    await crowd((i) => `about 100x ${i}`);
    const t = await target('misc:two', '100% done');
    const r = await nodes('100%');
    expect(r.hits.map((h) => h.id)).toEqual([t.id]);
  });

  it('`\\`: a term with a backslash matches it literally', async () => {
    await crowd((i) => `ab ${i}`);
    const t = await target('misc:three', 'a\\b path');
    const r = await nodes('a\\b');
    expect(r.hits.map((h) => h.id)).toEqual([t.id]);
  });
});

describe('#6385: the node predicates carry the escaped term (independent of candidate order)', () => {
  it('sends `my\\_app`, `100\\%` and `a\\\\b` as the name predicates, never the raw term', async () => {
    const spy = vi.spyOn(db.node, 'findMany');
    try {
      for (const q of ['my_app', '100%', 'a\\b']) await nodes(q);
      const contains: string[] = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node === null || typeof node !== 'object') return;
        for (const [key, value] of Object.entries(node)) {
          if (key === 'name' && value && typeof value === 'object' && 'contains' in value) contains.push((value as { contains: string }).contains);
          else walk(value);
        }
      };
      for (const [args] of spy.mock.calls) walk(args?.where);
      expect(new Set(contains)).toEqual(new Set(['my\\_app', '100\\%', 'a\\\\b']));
    } finally {
      spy.mockRestore();
    }
  });
});

describe('#6385: what still holds', () => {
  it('a `\\` before a colon is no error: it matches nothing instead of failing the request (Caspian)', async () => {
    await target('abc', 'abc');
    await expect(nodes('com\\:abc')).resolves.toMatchObject({ hits: [] });
    await expect(nodes('s\\:abc')).resolves.toMatchObject({ hits: [] });
  });

  it('a partial node URN still matches across the memory/loc boundary, with `:` or `::` and a scheme prefix', async () => {
    const t = await target('abc', 'abc');
    for (const q of ['com:kb:abc', 'com::kb:abc', 'hrn:node:s-org.com:kb:abc', 'KB:ABC']) {
      expect((await nodes(q)).hits.map((h) => h.id), q).toContain(t.id);
    }
  });

  it('matches case-insensitively and never returns a node of a memory the caller cannot read', async () => {
    const t = await target('misc:one', 'My_App Thing');
    await target('misc:hidden', 'my_app hidden', hiddenMemoryId);
    const r = await nodes('MY_APP');
    expect(r.hits.map((h) => h.id)).toEqual([t.id]);
    expect(r.total).toBe(1);
  });
});
