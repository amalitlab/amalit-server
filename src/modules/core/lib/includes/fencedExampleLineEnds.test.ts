/**
 * hadron-internal#97: an include tag written inside a fenced code block (one that holds a blank line) is text, whatever
 * ends the document's lines. core's readers of the code mask give a CRLF or lone-CR document the result of its LF twin:
 * the read-time splice and the write-time check. (The boot-prompt compile and lint are platform's:
 * `platform/lib/bootCompile/fencedExampleLineEnds.test.ts`.) Each pin below goes red on the mask that does not read a CR
 * as part of a line end (the one hadron-internal#97 replaced).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { ENDINGS, fenced, lf, live } from '../../../../shared/test/fencedExampleLineEnds.js';
import { generateId } from '../../../../shared/lib/id.js';
import { spliceIncludes } from './spliceIncludes.js';
import { assertIncludesWritable } from './writeIncludes.js';

let memoryId: string;
let n = 0;
const put = (loc: string, content: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content, tags: [] } });

beforeEach(async () => {
  await cleanDb(db);
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'fe', urn: `fe-core-${++n}.example` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'fe', urn: `fe-core-${n}.example:mem`, organizationId: orgId } })).id;
});

describe('a fenced example is text in every line ending: the read-time splice', () => {
  it.each(ENDINGS)('%s: the fenced tag stays as written, the live tag is spliced', async (_label, end) => {
    await put('parts:b', 'B');
    const text = fenced(end);
    expect(await spliceIncludes(db, {}, text, { memoryId })).toBe(text);
    expect(lf(await spliceIncludes(db, {}, live(end), { memoryId }))).toBe('# Title\nB\nafter');
  });
});

describe('a fenced example is text in every line ending: the write-time check', () => {
  it.each(ENDINGS)('%s: a fenced tag to nothing is not checked, a live tag to nothing is refused', async (_label, end) => {
    const writer = { memoryId, loc: 'w' };
    await expect(db.$transaction((tx) => assertIncludesWritable(tx, writer, fenced(end), null))).resolves.toEqual([]);
    await expect(db.$transaction((tx) => assertIncludesWritable(tx, writer, live(end), null))).rejects.toThrow();
  });
});
