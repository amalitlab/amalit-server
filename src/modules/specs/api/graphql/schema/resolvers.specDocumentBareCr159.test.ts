/**
 * hadron-internal#159 (cor:spc:030:02): assembling a document does not fail because of a body's content. The body-end pass reads a fence run on
 * a line's first segment (a bare CR ends a line for the readers) and tolerates U+2028 and U+2029 on it; `Query.specDocument` returns a string.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { neutraliseBodyEnd } from '../../../lib/specDocument/unterminatedHtml.js';
import { neutraliseBodyEnd as reference } from '../../../test/bodyEndReference.js';

const BODIES: Record<string, string> = {
  'tilde fence, CR in the opener, a later item, an indented last fence': '- ~~~\rx\n- a\n  ~~~',
  'the same after an item with its own fence': '- a\n  ~~~\rx\n  ~~~\n- b\n\n  ~~~\n',
  'backtick fence, CR in the opener': '- ```\rx\n- a\n  ```\ncode',
  'column-0 fence, CR in the opener': '```\rx\n- a\n  ```\ncode',
  'a backtick in the text after the CR is not the opener\'s info string': '- ```\rx`y\n- a\n  ```',
  'CR right after the run, run last on the line': '- ~~~\r',
  'a backtick after the CR is on the next line, so the run still opens a fence': '1. ```\rx`y\n- - -\n  ```',
  'the same after a text line': 'T.\n\n1. ```\rx`y\n- - -\n  ```\n',
  'a spaced break after the CR opener': '- ```\rx\n- - -\n  ```',
  'a spaced break under a text line, a blank between': 'T.\n\n- ```\rx\n\n  - - -\n\n  ```',
  'a CR opener of an item\'s own fence, then a spaced break': '- a\n  ```\rx\n  - - -\n  ```\n',
  'a closed CR-opener fence, then a spaced break and a fence': '- ~~~\rx\n  ~~~\n- - -\n\n  ```',
};

describe('a bare CR after a fence run (hadron-internal#159)', () => {
  // The readers end a line at a bare CR (cor:spc:030:02, #5291), so the pass must answer for a body as for its twin whose CRs are LFs.
  it.each(Object.entries(BODIES))('answers as for the LF twin, and as the reference copy does: %s', (_name, body) => {
    const out = neutraliseBodyEnd(body);
    expect(typeof out).toBe('string');
    expect(out.replace(/\r/g, '\n')).toBe(neutraliseBodyEnd(body.replace(/\r/g, '\n')));
    expect(reference(body)).toBe(out);
  });

  it('the CR-free control returns the body as written', () => {
    expect(neutraliseBodyEnd('- ~~~\nx\n- a\n  ~~~')).toBe('- ~~~\nx\n- a\n  ~~~');
  });
});

// U+2028 and U+2029 are no line end for the readers, and `.` does not match them: the pass reads them as ordinary characters of the line.
const SEPARATORS: Record<string, string> = {
  'LS in the opener, a later item, an indented last fence': '- ~~~\u2028x\n- a\n  ~~~',
  'PS in the opener': '- ```\u2029x\n- a\n  ```\ncode',
  'LS before the run': '-\u2028~~~\n- a\n  ~~~',
  'LS and CR together': '- ~~~\u2028x\ry\n- a\n  ~~~',
};

describe('U+2028 and U+2029 on a fence line (hadron-internal#159)', () => {
  it.each(Object.entries(SEPARATORS))('reads the separator as an ordinary character: %s', (_name, body) => {
    const plain = (text: string): string => text.replace(/[\u2028\u2029]/g, ' ');
    expect(plain(neutraliseBodyEnd(body))).toBe(neutraliseBodyEnd(plain(body)));
    expect(reference(body)).toBe(neutraliseBodyEnd(body));
  });
});

describe('Query.specDocument with such a body, written through the write path', () => {
  let admin: { id: string };
  let draft: { id: string };
  const asAdmin = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: [] });
  const M = resolvers.Mutation as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<{ id: string }>>;
  const read = (loc: string) =>
    (resolvers.Query as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<{ markdown: string; entries: { loc: string; content: string | null }[] }>>)
      .specDocument(null, { memoryRef: draft.id, loc }, asAdmin());

  beforeEach(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Cr Org', urn: 'cr159.example' } });
    admin = await db.user.create({ data: { githubId: 15901, githubUsername: 'cr-admin', roles: [] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    draft = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs', draftCorpus: true }, asAdmin());
  });

  it.each(Object.entries(BODIES))('renders the document: %s', async (_name, body) => {
    const input = (loc: string, name: string, content: string) => ({ memoryRef: draft.id, loc, name, content, role: 'spec', abstract: `About ${loc}.`, tags: ['spec'] });
    await M.createSpecNode(null, { input: input('fx:159', 'Feature: Host', '# Feature: Host\n\nText.') }, asAdmin());
    await M.createSpecNode(null, { input: input('fx:159:01', 'Rule: Part', body) }, asAdmin());
    const stored = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'fx:159:01' } });
    // Whether the write path keeps a bare CR is not ruled (cor:spc:030:02), and nothing here depends on it: the part's body is read as stored.
    const doc = await read('fx:159');
    expect(doc.entries.map((e) => e.loc)).toContain('fx:159:01');
    expect(doc.markdown).toContain(neutraliseBodyEnd(stored.content ?? ''));
  });
});
