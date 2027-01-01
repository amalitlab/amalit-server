/**
 * hadron-internal#97: an include tag written inside a fenced code block (one that holds a blank line) is text, whatever
 * ends the document's lines. Every reader of the code mask gives a CRLF document the result of its LF twin: the read-time
 * splice, the write-time check, the boot-prompt compile and the boot-prompt lint. Each pin below goes red on the mask that
 * does not read a CR as part of a line end (the one this change replaced).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { spliceIncludes } from '../../../core/lib/includes/spliceIncludes.js';
import { assertIncludesWritable } from '../../../core/lib/includes/writeIncludes.js';
import { lintSourceWarnings } from '../bootPromptLint.js';
import { assembleBootPrompt, type AssembleInput } from './assemble.js';

const ENDINGS: Array<[string, string]> = [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['mixed', 'mixed']];
/** The lines joined with `end`; `mixed` takes LF, CRLF and a lone CR in turn (never two ends that fuse into one). */
const join = (lines: string[], end: string): string =>
  end === 'mixed' ? lines.reduce((acc, line, i) => acc + (i === 0 ? '' : ['\n', '\r\n', '\r'][i % 3]!) + line, '') : lines.join(end);
/** A fenced example that holds a blank line, then a tag the reader must not expand. */
const fenced = (end: string): string => join(['# Title', '```', 'example', '', '{{> parts:b }}', '```', 'after'], end);
/** The same, with the tag outside any fence: the control, so a reader that expands nothing is not read as right. */
const live = (end: string): string => join(['# Title', '{{> parts:b }}', 'after'], end);
const lf = (text: string): string => text.replace(/\r\n|\r/g, '\n');

let orgId: string;
let memoryId: string;
let agentId: string;
let userId: string;
let n = 0;
const put = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content, tags: [], ...extra } as never });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'fe', urn: `fe-${++n}.example` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'fe', urn: `fe-${n}.example:mem`, organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'fe', urn: `fe-${n}.example:agent`, organizationId: orgId, systemMemoryId: memoryId, visibility: 'ORGANIZATION' } })).id;
  userId = (await db.user.create({ data: { handle: `fe-user-${n}`, roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
});

describe('a fenced example is text in every line ending: the read-time splice', () => {
  it.each(ENDINGS)('%s: the fenced tag stays as written, the live tag is spliced', async (_label, end) => {
    await put('parts:b', 'B');
    const text = fenced(end);
    expect(await spliceIncludes(db as never, {}, text, { memoryId })).toBe(text);
    expect(lf(await spliceIncludes(db as never, {}, live(end), { memoryId }))).toBe('# Title\nB\nafter');
  });
});

describe('a fenced example is text in every line ending: the write-time check', () => {
  it.each(ENDINGS)('%s: a fenced tag to nothing is not checked, a live tag to nothing is refused', async (_label, end) => {
    const writer = { memoryId, loc: 'w' };
    await expect(assertIncludesWritable(db as never, writer, fenced(end), null)).resolves.toEqual([]);
    await expect(assertIncludesWritable(db as never, writer, live(end), null)).rejects.toThrow();
  });
});

describe('a fenced example is text in every line ending: the boot-prompt compile', () => {
  const input = async (text: string): Promise<AssembleInput> => {
    const src = await put('boot:source', text, { role: 'boot-prompt' });
    return { target: { kind: 'AGENT', agentId }, installMemoryId: null, source: { nodeId: src.id, memoryId }, recipient: { kind: 'org', orgId }, callerCanRead: async () => true };
  };
  it.each(ENDINGS)('%s: the compiled text keeps the fenced tag and the occurrences hold the source alone (the live control adds the included node)', async (_label, end) => {
    await put('parts:b', 'B');
    const plan = await assembleBootPrompt(db, await input(fenced(end)));
    expect(plan.text).toBe(fenced(end));
    expect(plan.occurrences.map((o) => o.kind)).toEqual(['source']);
    await db.node.deleteMany({ where: { memoryId, loc: 'boot:source' } });
    const liveplan = await assembleBootPrompt(db, await input(live(end)));
    expect(lf(liveplan.text)).toBe('# Title\nB\nafter');
    expect(liveplan.occurrences).toHaveLength(2);
  });
});

describe('a fenced example is text in every line ending: the boot-prompt lint', () => {
  it.each(ENDINGS)('%s: a fenced tag to nothing draws no warning, a live one does', async (_label, end) => {
    const ctx = { workerCredential: null, db, userId, roles: [] } as never;
    const row = (content: string) => ({ id: generateId(), memoryId, content, role: 'boot-prompt', nodeType: null });
    expect(await lintSourceWarnings(ctx, row(fenced(end)))).toEqual([]);
    expect(await lintSourceWarnings(ctx, row(live(end)))).toEqual([expect.objectContaining({ kind: 'BROKEN_INCLUDE' })]);
  });
});
