/**
 * hadron-internal#159 (cor:spc:030:02): assembling a document must not fail because of a body's content. A bare CR after a fence run in a
 * list item made the body-end pass throw, so one part's body failed the whole `Query.specDocument`. The expected result is a string.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { neutraliseBodyEnd } from '../../../lib/specDocument/unterminatedHtml.js';

const BODIES: Record<string, string> = {
  'tilde fence, CR in the opener, a later item, an indented last fence': '- ~~~\rx\n- a\n  ~~~',
  'the same after an item with its own fence': '- a\n  ~~~\rx\n  ~~~\n- b\n\n  ~~~\n',
  'backtick fence, CR in the opener': '- ```\rx\n- a\n  ```\ncode',
  'column-0 fence, CR in the opener': '```\rx\n- a\n  ```\ncode',
  'a backtick in the text after the CR is not the opener\'s info string': '- ```\rx`y\n- a\n  ```',
  'CR right after the run, run last on the line': '- ~~~\r',
  'a spaced break after the CR opener': '- ```\rx\n- - -\n  ```',
  'a spaced break under a text line, a blank between': 'T.\n\n- ```\rx\n\n  - - -\n\n  ```',
  'a CR opener of an item\'s own fence, then a spaced break': '- a\n  ```\rx\n  - - -\n  ```\n',
  'a closed CR-opener fence, then a spaced break and a fence': '- ~~~\rx\n  ~~~\n- - -\n\n  ```',
};

describe('a bare CR after a fence run (hadron-internal#159)', () => {
  it.each(Object.entries(BODIES))('neutraliseBodyEnd returns a string: %s', (_name, body) => {
    expect(typeof neutraliseBodyEnd(body)).toBe('string');
  });

  it('the CR-free control returns a string', () => {
    expect(typeof neutraliseBodyEnd('- ~~~\nx\n- a\n  ~~~')).toBe('string');
  });
});

describe('Query.specDocument with such a body, written through the write path', () => {
  let admin: { id: string };
  let draft: { id: string };
  const as = (): Context => ({ db, userId: admin.id, roles: [] });
  const M = resolvers.Mutation as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<{ id: string }>>;
  const read = (loc: string) =>
    (resolvers.Query as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<{ markdown: string; entries: { loc: string; content: string | null }[] }>>)
      .specDocument(null, { memoryRef: draft.id, loc }, as());

  beforeEach(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Cr Org', urn: 'cr159.example' } });
    admin = await db.user.create({ data: { githubId: 15901, githubUsername: 'cr-admin', roles: [] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    draft = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs', draftCorpus: true }, as());
  });

  it.each(Object.entries(BODIES))('renders the document: %s', async (_name, body) => {
    const input = (loc: string, name: string, content: string) => ({ memoryRef: draft.id, loc, name, content, role: 'spec', abstract: `About ${loc}.`, tags: ['spec'] });
    await M.createSpecNode(null, { input: input('fx:159', 'Feature: Host', '# Feature: Host\n\nText.') }, as());
    await M.createSpecNode(null, { input: input('fx:159:01', 'Rule: Part', body) }, as());
    const stored = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'fx:159:01' } });
    // Whether the write path keeps the CR is not ruled (cor:spc:030:02); the fix must not rely on it, so say which it was.
    const kept = (stored.content ?? '').includes('\r');
    const doc = await read('fx:159');
    expect(typeof doc.markdown).toBe('string');
    expect(doc.entries.map((e) => e.loc)).toContain('fx:159:01');
    expect(kept, 'the write path kept the bare CR').toBe(true);
  });
});
