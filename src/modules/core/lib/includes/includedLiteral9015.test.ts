/**
 * amalit-server#9015 (QAIS = A, Holger 2026-12-27; hrn:node:hadronmemory.com:specs:cor:dmo:150:03): a node that
 * INCLUDES a literal node (`record`, `chat-message`, or one a run wrote, `data.appRunId`) gets that node's text
 * exactly as stored. Its include tags and its `{{variables}}` stay text, whatever the includer's render does around
 * it. Literal is decided by the LIVE node's type and stamp, also for a `rev=N` pin. The write-time cycle walk stops
 * at a literal node, since no read can follow a tag through one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../shared/lib/crypto.js';
import { compileTemplate } from './template.js';
import { restoreLiteralBodies, spliceIncludes } from './spliceIncludes.js';
import { assertIncludesWritable } from './writeIncludes.js';
import { ResolutionBudget, ContentResolutionLimitError } from './resolutionBudget.js';
import { sessionKeyCache } from '../sessionKeyCache.js';
import { encryptNodeFields } from '../nodeCrypto.js';
import * as guardModule from './literalGuard.js';

vi.mock('./literalGuard.js', async importOriginal => {
  const real = await importOriginal<typeof import('./literalGuard.js')>();
  return { ...real, makeLiteralBodyGuard: vi.fn(real.makeLiteralBodyGuard) };
});

let orgId: string;
let memoryId: string;
let n = 0;

const put = (loc: string, content: string, extra: Record<string, unknown> = {}, mem = memoryId) =>
  db.node.create({ data: { id: generateId(), memoryId: mem, loc, name: loc, nodeType: 'info', content, tags: [], ...extra } as never });
const compile = (text: string, data: Record<string, unknown> | null = null, opts: { budget?: ResolutionBudget } = {}) =>
  compileTemplate(text, data, memoryId, db, {}, undefined, opts);
const splice = (text: string) => spliceIncludes(db as never, {}, text, { memoryId });

/** A body that would act as a template: an include tag, a variable, a cross-node reference and a section. */
const BODY = 'x {{> other}} y {{name}} z {{other.k}} {{#name}}S{{/name}}';

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'lit', urn: `lit-${++n}.example` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'lit', urn: `lit-${n}.example:mem`, organizationId: orgId } })).id;
  await put('other', 'OTHER', { data: { k: 'K' } });
});

describe('#9015 part 1: an included literal node is spliced exactly as stored', () => {
  it('a record, a chat-message and a run-written info node: their include tags stay text (splice alone)', async () => {
    await put('rec', BODY, { nodeType: 'record' });
    await put('msg', BODY, { nodeType: 'chat-message' });
    await put('run', BODY, { data: { appRunId: 'run-1' } });
    for (const loc of ['rec', 'msg', 'run']) {
      expect(await splice(`A {{> ${loc}}} B`)).toBe(`A ${BODY} B`);
    }
  });

  it('control: an ordinary info node is still a template (its tag is spliced)', async () => {
    await put('tpl', 'x {{> other}} y');
    expect(await splice('A {{> tpl}} B')).toBe('A x OTHER y B');
  });

  it('a literal body is charged as spliced text, so a splice with no render still meets the byte limit (#40; Ruth P3-1)', async () => {
    await put('rec', 'L'.repeat(600), { nodeType: 'record' });
    const run = (maxBytes: number) =>
      spliceIncludes(db as never, {}, '{{> rec}}', { memoryId }, { budget: new ResolutionBudget({ maxBytes }) });
    await expect(run(700)).resolves.toBe('L'.repeat(600));
    await expect(run(500)).rejects.toBeInstanceOf(ContentResolutionLimitError);
  });

  it('a literal node reached through a template is literal too, at any depth', async () => {
    await put('rec', BODY, { nodeType: 'record' });
    await put('mid', '[{{> rec}}]');
    expect(await splice('A {{> mid}} B')).toBe(`A [${BODY}] B`);
  });
});

describe('#9015 part 2: the includer\'s render does not reach into a literal node', () => {
  it('variables, references and sections in an included record stay text, while the includer\'s own render', async () => {
    await put('rec', BODY, { nodeType: 'record' });
    expect(await compile('{{name}}: {{> rec}} {{other.k}}', { name: 'N' })).toBe(`N: ${BODY} K`);
  });

  it('a run-written node and a chat-message the same', async () => {
    await put('run', BODY, { data: { appRunId: 'run-1' } });
    await put('msg', BODY, { nodeType: 'chat-message' });
    expect(await compile('{{> run}}|{{> msg}}', { name: 'N' })).toBe(`${BODY}|${BODY}`);
  });

  it('control: an ordinary info node\'s variables are rendered', async () => {
    await put('tpl', 'y {{name}} z');
    expect(await compile('{{> tpl}}', { name: 'N' })).toBe('y N z');
  });

  it('an includer that changes the delimiters cannot make the literal text act either', async () => {
    await put('rec', 'a <% name %> b', { nodeType: 'record' });
    expect(await compile('{{=<% %>=}}<% name %>: {{> rec}}', { name: 'N' })).toBe('N: a <% name %> b');
  });

  it('a literal body inside a section is placed once per iteration, and an empty section drops it', async () => {
    await put('rec', '{{name}}', { nodeType: 'record' });
    expect(await compile('{{#items}}[{{> rec}}]{{/items}}', { items: [1, 2] })).toBe('[{{name}}][{{name}}]');
    expect(await compile('{{#none}}[{{> rec}}]{{/none}}', { none: false })).toBe('');
  });

  it('a literal body repeated by a section is charged as rendered output each time it is placed (#40)', async () => {
    // Two placements write 800 bytes of body (plus, since #9015, two short placeholders the render also pays for);
    // three write 1,200. Uncharged at the restore, three placements would fit in 1,000 bytes.
    await put('rec', 'L'.repeat(400), { nodeType: 'record' });
    const tpl = '{{#items}}{{> rec}}{{/items}}';
    expect(await compile(tpl, { items: [1, 2] }, { budget: new ResolutionBudget({ maxBytes: 1000 }) })).toBe('L'.repeat(800));
    await expect(compile(tpl, { items: [1, 2, 3] }, { budget: new ResolutionBudget({ maxBytes: 1000 }) }))
      .rejects.toBeInstanceOf(ContentResolutionLimitError);
  });

  it('literal text that looks like the internal placeholder is served as written', async () => {
    await put('rec', '\u0001hrn-lit-0\u0001 {{x}}', { nodeType: 'record' });
    expect(await compile('{{> rec}}', null)).toBe('\u0001hrn-lit-0\u0001 {{x}}');
  });

  it('a body guard found in the template or in the data is discarded and drawn again; a body may hold it', async () => {
    const bad = '\u0001hrn-body-collides\u0001';
    const make = vi.mocked(guardModule.makeLiteralBodyGuard);
    await put('rec', `r ${bad} {{name}}`, { nodeType: 'record' });
    try {
      make.mockClear().mockReturnValueOnce(bad);
      expect(await compile(`t ${bad} {{> rec}}`, { name: 'N' })).toBe(`t ${bad} r ${bad} {{name}}`);
      expect(make).toHaveBeenCalledTimes(2);
      make.mockClear().mockReturnValueOnce(bad);
      expect(await compile('{{name}} {{> rec}}', { name: bad })).toBe(`${bad} r ${bad} {{name}}`);
      expect(make).toHaveBeenCalledTimes(2);
      // Only the body holds it: no redraw is needed, the body goes back after every restore.
      make.mockClear().mockReturnValueOnce(bad);
      expect(await compile('{{> rec}}', null)).toBe(`r ${bad} {{name}}`);
      expect(make).toHaveBeenCalledTimes(1);
    } finally { make.mockReset().mockImplementation((await vi.importActual<typeof import('./literalGuard.js')>('./literalGuard.js')).makeLiteralBodyGuard); }
  });

  it('a stamp is read from the decrypted data of an encrypted memory', async () => {
    const sealed = (await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'sealed', urn: `lit-${n}.example:sealed`, organizationId: orgId, isEncrypted: true },
    })).id;
    sessionKeyCache.set(generateId(), sealed, generateDataKey(), { memoryClass: 'private' });
    try {
      const info = { id: sealed, isEncrypted: true };
      const fields = encryptNodeFields({ content: 'r {{name}}', data: { appRunId: 'run-1' } }, info);
      await put('run', fields.content as string, { data: fields.data }, sealed);
      const plain = encryptNodeFields({ content: 'p {{name}}', data: { other: 1 } }, info);
      await put('tpl', plain.content as string, { data: plain.data }, sealed);
      const out = await compileTemplate('{{> run}}|{{> tpl}}', { name: 'N' }, sealed, db, {});
      expect(out).toBe('r {{name}}|p N');
    } finally { sessionKeyCache.clear(); }
  });
});

describe('#9015: restoring held bodies refuses a placeholder it did not place (Anita, BLIND F1)', () => {
  const held = { guard: '\u0001G\u0001', bodies: ['B0'] };
  it('places a held body, and throws on an unbalanced or unknown placeholder instead of writing text', () => {
    expect(restoreLiteralBodies('a \u0001G\u00010\u0001G\u0001 b', held)).toBe('a B0 b');
    expect(() => restoreLiteralBodies('a \u0001G\u00010 b', held)).toThrow(/unbalanced/);
    expect(() => restoreLiteralBodies('a \u0001G\u00017\u0001G\u0001 b', held)).toThrow(/names no body/);
    expect(() => restoreLiteralBodies('a \u0001G\u0001x\u0001G\u0001 b', held)).toThrow(/names no body/);
    // #9101 item 2: the index is digits only. An empty one would read as body 0 (`Number('')`), and so would ' 0' and '+0'.
    for (const index of ['', ' 0', '+0', '-1', '0x0', '1.5', '0 ', '\u0660']) {
      expect(() => restoreLiteralBodies(`a \u0001G\u0001${index}\u0001G\u0001 b`, held), JSON.stringify(index)).toThrow(/names no body/);
    }
  });
});

describe('#9015 part 4: a rev=N pin decides by the live node\'s type and stamp', () => {
  const revision = (nodeId: string, revNo: number, content: string, nodeType: string) =>
    db.nodeRevision.create({ data: { nodeId, memoryId, loc: 'pinned', name: 'pinned', content, revNo, nodeType, tags: [], changes: [] } as never });

  it('a node that is a record now: its pinned revision, written while it was info, is literal', async () => {
    const node = await put('pinned', 'now', { nodeType: 'record', revSeq: 2 });
    await revision(node.id, 1, 'then {{> other}} {{name}}', 'info');
    expect(await compile('{{> pinned rev=1}}', { name: 'N' })).toBe('then {{> other}} {{name}}');
  });

  it('a node that is info now: its pinned revision, written while it was a record, is a template', async () => {
    const node = await put('pinned', 'now', { revSeq: 2 });
    await revision(node.id, 1, 'then {{> other}} {{name}}', 'record');
    expect(await compile('{{> pinned rev=1}}', { name: 'N' })).toBe('then OTHER N');
  });

  it('a run stamp added since the pinned revision makes the revision literal', async () => {
    const node = await put('pinned', 'now', { revSeq: 2, data: { appRunId: 'run-1' } });
    await revision(node.id, 1, 'then {{name}}', 'info');
    expect(await compile('{{> pinned rev=1}}', { name: 'N' })).toBe('then {{name}}');
  });
});

describe('#9015 part 3 of the write: the cycle walk stops at a literal node', () => {
  const writable = (writer: { id: string; loc: string }, content: string) =>
    assertIncludesWritable(db as never, { id: writer.id, memoryId, loc: writer.loc }, content, null);

  it('a chain back to the writer through a record is no cycle: the record\'s tag never resolves', async () => {
    const writer = await put('w', 'plain');
    await put('rec', 'back {{> w}}', { nodeType: 'record' });
    await put('mid', '{{> rec}}');
    await expect(writable(writer, 'loop {{> mid}}')).resolves.toHaveLength(1);
  });

  it('the same through a run-written node', async () => {
    const writer = await put('w', 'plain');
    await put('run', 'back {{> w}}', { data: { appRunId: 'run-1' } });
    await expect(writable(writer, 'loop {{> run}}')).resolves.toHaveLength(1);
  });

  it('a run stamp in an encrypted memory is read from the decrypted data', async () => {
    const sealed = (await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'sealed-w', urn: `lit-${n}.example:sealed-w`, organizationId: orgId, isEncrypted: true },
    })).id;
    sessionKeyCache.set(generateId(), sealed, generateDataKey(), { memoryClass: 'private' });
    try {
      const fields = encryptNodeFields({ content: 'back {{> w}}', data: { appRunId: 'run-1' } }, { id: sealed, isEncrypted: true });
      await put('w', 'plain', {}, sealed);
      const writer = await db.node.findFirstOrThrow({ where: { memoryId: sealed, loc: 'w' } });
      await put('run', fields.content as string, { data: fields.data }, sealed);
      await expect(assertIncludesWritable(db as never, { id: writer.id, memoryId: sealed, loc: 'w' }, 'loop {{> run}}', null))
        .resolves.toHaveLength(1);
    } finally { sessionKeyCache.clear(); }
  });

  it('control: the same chain through an ordinary info node is refused as a cycle', async () => {
    const writer = await put('w', 'plain');
    await put('tpl', 'back {{> w}}');
    await put('mid', '{{> tpl}}');
    await expect(writable(writer, 'loop {{> mid}}')).rejects.toMatchObject({ extensions: { code: 'INCLUDE_CYCLE' } });
  });

  it('a direct self-include is still refused, whatever the writer is', async () => {
    const writer = await put('w', 'plain', { nodeType: 'record' });
    await expect(writable(writer, 'me {{> w}}')).rejects.toMatchObject({ extensions: { code: 'INCLUDE_CYCLE' } });
  });
});
