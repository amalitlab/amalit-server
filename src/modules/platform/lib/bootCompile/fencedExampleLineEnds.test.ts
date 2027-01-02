/**
 * hadron-internal#97: an include tag written inside a fenced code block (one that holds a blank line) is text, whatever
 * ends the document's lines. platform's readers of the code mask give a CRLF or lone-CR document the result of its LF
 * twin: the boot-prompt compile and the boot-prompt lint. (The read-time splice and the write-time check are core's:
 * `core/lib/includes/fencedExampleLineEnds.test.ts`.) Each pin below goes red on the mask that does not read a CR as part
 * of a line end (the one hadron-internal#97 replaced).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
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
const put = (loc: string, content: string, extra: { role?: string } = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content, tags: [], ...extra } });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'fe', urn: `fe-${++n}.example` } })).id;
  memoryId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'fe', urn: `fe-${n}.example:mem`, organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'fe', urn: `fe-${n}.example:agent`, organizationId: orgId, systemMemoryId: memoryId, visibility: 'ORGANIZATION' } })).id;
  userId = (await db.user.create({ data: { handle: `fe-user-${n}`, roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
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
    const ctx = { workerCredential: null, db, userId, roles: [] };
    const row = (content: string) => ({ id: generateId(), memoryId, content, role: 'boot-prompt', nodeType: null });
    expect(await lintSourceWarnings(ctx, row(fenced(end)))).toEqual([]);
    expect(await lintSourceWarnings(ctx, row(live(end)))).toEqual([expect.objectContaining({ kind: 'BROKEN_INCLUDE' })]);
  });
});
