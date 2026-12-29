/**
 * amalit-server#9105 at the writer: `assertIncludesWritable` judges a node literal from its STORED row, and only for a caller
 * that says the row is written (`rowIsWritten`). A caller that checks before it writes (git sync) keeps every check, since the
 * row it would read is the prior one. An encrypted memory's run stamp is read with the key; with no key every check runs.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../sessionKeyCache.js';
import { encryptNodeFields } from '../nodeCrypto.js';
import { assertIncludesWritable, dropIncludeEdgesIfLiteral, includeRefusalCode, syncDerivedIncludesEdges } from './writeIncludes.js';

let orgId: string;
let memoryId: string;
let n = 0;
const BAD = '{{> missing:nowhere}}';
const put = (loc: string, extra: Record<string, unknown> = {}, mem = memoryId) =>
  db.node.create({ data: { id: generateId(), memoryId: mem, loc, name: loc, nodeType: 'info', content: 'x', tags: [], ...extra } as never });
const check = async (loc: string, opts: Parameters<typeof assertIncludesWritable>[5] = {}, mem = memoryId, text = `t ${BAD}`) => {
  const row = await db.node.findFirstOrThrow({ where: { memoryId: mem, loc } });
  try { return { tags: await assertIncludesWritable(db as never, row, text, [mem], undefined, opts), code: null }; }
  catch (e) { return { tags: null, code: includeRefusalCode(e) }; }
};

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'w', urn: `w9105-${++n}.example` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'w', urn: `w9105-${n}.example:mem`, organizationId: orgId } })).id;
});

describe('assertIncludesWritable and the stored row (#9105)', () => {
  it('a written literal row (record, chat-message, run stamp) takes the tag as text: no refusal, no tags, so no edge', async () => {
    await put('rec', { nodeType: 'record' });
    await put('msg', { nodeType: 'chat-message' });
    await put('run', { data: { appRunId: 'run-1' } });
    for (const loc of ['rec', 'msg', 'run']) expect(await check(loc, { rowIsWritten: true })).toEqual({ tags: [], code: null });
  });

  it('a written page keeps the refusal; the same literal row keeps it for a caller that checks before it writes (git sync)', async () => {
    await put('page');
    await put('rec', { nodeType: 'record' });
    expect((await check('page', { rowIsWritten: true })).code).toBe('INCLUDE_TARGET_UNAVAILABLE');
    // git sync: the system write skips only the read check, so a malformed tag in a literal row's file is still refused there
    expect((await check('rec', { includeSystemWrite: true }, memoryId, 't {{> b nope}}')).code).toBe('INVALID_INCLUDE');
    expect((await check('rec', {})).code).toBe('INCLUDE_TARGET_UNAVAILABLE');
  });

  it('an encrypted memory: the run stamp is read with the key; with no key the strict reading holds and every check runs', async () => {
    const sealed = (await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'sealed', urn: `w9105-${n}.example:sealed`, organizationId: orgId, isEncrypted: true },
    })).id;
    sessionKeyCache.set(generateId(), sealed, generateDataKey(), { memoryClass: 'private' });
    try {
      const enc = encryptNodeFields({ content: 'x', data: { appRunId: 'run-1' } }, { id: sealed, isEncrypted: true });
      await put('stamped', { content: enc.content, data: enc.data }, sealed);
      expect(await check('stamped', { rowIsWritten: true }, sealed)).toEqual({ tags: [], code: null });
      sessionKeyCache.clear();
      expect((await check('stamped', { rowIsWritten: true }, sealed)).code).toBe('INCLUDE_TARGET_UNAVAILABLE');
      // a literal TYPE needs no key (BLIND F5): a record in an encrypted memory is literal with the key gone
      await put('sealedrec', { nodeType: 'record' }, sealed);
      expect(await check('sealedrec', { rowIsWritten: true }, sealed)).toEqual({ tags: [], code: null });
    } finally { sessionKeyCache.clear(); }
  });
});

describe('storedRowIsLiteral and dropIncludeEdgesIfLiteral, the branches around the stamp (#9203)', () => {
  it('#9203 item 1: an encrypted run stamp that will not open (another key) takes the strict reading: not literal, every check runs', async () => {
    const sealed = (await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'sealed2', urn: `w9105-${n}.example:sealed2`, organizationId: orgId, isEncrypted: true },
    })).id;
    try {
      sessionKeyCache.set(generateId(), sealed, generateDataKey(), { memoryClass: 'private' });
      const enc = encryptNodeFields({ content: 'x', data: { appRunId: 'run-1' } }, { id: sealed, isEncrypted: true });
      await put('stamped', { content: enc.content, data: enc.data }, sealed);
      // Control: with the key it was sealed with, the stamp opens and the row is literal.
      expect(await check('stamped', { rowIsWritten: true }, sealed)).toEqual({ tags: [], code: null });
      // A key is present but it is not the one that sealed the row: the open fails, and the answer is "not literal".
      sessionKeyCache.clear();
      sessionKeyCache.set(generateId(), sealed, generateDataKey(), { memoryClass: 'private' });
      expect((await check('stamped', { rowIsWritten: true }, sealed)).code).toBe('INCLUDE_TARGET_UNAVAILABLE');
    } finally { sessionKeyCache.clear(); }
  });

  it('#9203 item 2: dropIncludeEdgesIfLiteral drops a literal node\'s derived edges and keeps a page\'s (control)', async () => {
    await put('target');
    const tagged = async (loc: string, extra: Record<string, unknown> = {}) => {
      const row = await put(loc, { content: 't {{> target}}', ...extra });
      const tags = await assertIncludesWritable(db as never, row as never, 't {{> target}}', [memoryId]);
      await syncDerivedIncludesEdges(db as never, row as never, tags, [memoryId]);
      return row;
    };
    const edges = (id: string) => db.edge.count({ where: { sourceId: id, governedKind: 'INCLUDE' } });
    const page = await tagged('page');
    expect(await edges(page.id)).toBe(1);
    await dropIncludeEdgesIfLiteral(db as never, page as never);
    expect(await edges(page.id), 'a page keeps its derived edges').toBe(1);
    // The same node retyped to a record: its edges go.
    await db.node.update({ where: { id: page.id }, data: { nodeType: 'record' } });
    await dropIncludeEdgesIfLiteral(db as never, page as never);
    expect(await edges(page.id)).toBe(0);
  });
});
