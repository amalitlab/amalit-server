/**
 * amalit-server#9015 part 3 (QAIS = A; hrn:node:hadronmemory.com:specs:cor:dmo:150:03, the compile refusal Proposed
 * for Holger to confirm): a compiled boot prompt is resolved again when it is read (its include tags) and filled at
 * bind (its variables), so a literal node's tag or variable placed in it as text would act later. The compile
 * therefore refuses an included literal node (`record`, `chat-message`, or run-written `data.appRunId`) whose
 * selected text holds `{{`, with BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE at the includer's tag. Literal is decided by the
 * live node, also for a `rev=N` pin. A literal node with no template syntax is placed as stored.
 */
import Mustache from 'mustache';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { assembleBootPrompt, BootCompileRefusal, type AssembleInput } from './assemble.js';

let orgId: string;
let agentId: string;
let mem: string;
let n = 0;

const put = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: mem, loc, name: loc, content, ...extra } as never });

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'bl', urn: `bl-${++n}.example` } })).id;
  mem = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'bl-sys', urn: `bl-${n}.example:sys`, organizationId: orgId } })).id;
  agentId = (await db.agent.create({
    data: { id: generateId(), name: 'bl', urn: `bl-${n}.example:agent`, organizationId: orgId, systemMemoryId: mem, visibility: 'ORGANIZATION' },
  })).id;
});

const input = async (text: string): Promise<AssembleInput> => {
  const src = await put('boot:source', text, { role: 'boot-prompt' });
  return {
    target: { kind: 'AGENT', agentId },
    installMemoryId: null,
    source: { nodeId: src.id, memoryId: src.memoryId },
    recipient: { kind: 'org', orgId },
    callerCanRead: async () => true,
  };
};
const refusal = async (p: Promise<unknown>) => {
  try { await p; return 'NO_REFUSAL'; } catch (e) { if (e instanceof BootCompileRefusal) return `${e.code}@${e.position?.line}:${e.position?.column}`; throw e; }
};

describe('#9015: the boot-prompt compile refuses an included literal node that holds a tag or variable', () => {
  it('a record holding an include tag, a variable, or a tag written as code', async () => {
    await put('parts:b', 'B');
    await put('parts:tag', 'see {{> parts:b}}', { nodeType: 'record' });
    await put('parts:var', 'hi {{worker.name}}', { nodeType: 'record' });
    await put('parts:code', 'eg `{{> parts:b}}`', { nodeType: 'record' });
    for (const loc of ['parts:tag', 'parts:var', 'parts:code']) {
      expect(await refusal(assembleBootPrompt(db, await input(`Hi.\n {{> ${loc}}}`)))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@2:2');
      await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    }
  });

  it('a chat-message and a run-written info node the same', async () => {
    await put('parts:msg', 'hi {{worker.name}}', { nodeType: 'chat-message' });
    await put('parts:run', 'hi {{worker.name}}', { nodeType: 'info', data: { appRunId: 'run-1' } });
    expect(await refusal(assembleBootPrompt(db, await input('{{> parts:msg}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:1');
    await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    expect(await refusal(assembleBootPrompt(db, await input('{{> parts:run}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:1');
  });

  it('a literal node reached through a part refuses at the part\'s tag, not past it', async () => {
    await put('parts:rec', 'hi {{worker.name}}', { nodeType: 'record' });
    await put('parts:mid', 'x\n  {{> parts:rec}}');
    expect(await refusal(assembleBootPrompt(db, await input('{{> parts:mid}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@2:3');
  });

  it('a rev=N pin is judged by the live node: a record now refuses its pinned revision written as info', async () => {
    const rec = await put('parts:pin', 'now plain', { nodeType: 'record', revSeq: 2 });
    await db.nodeRevision.create({
      data: { nodeId: rec.id, memoryId: mem, loc: 'parts:pin', name: 'parts:pin', content: 'then {{worker.name}}', revNo: 1, nodeType: 'info', tags: [], changes: [] } as never,
    });
    expect(await refusal(assembleBootPrompt(db, await input('{{> parts:pin rev=1}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:1');
  });

  it('a literal body that starts or ends with a brace refuses, so no {{ forms across a boundary (Ruth, SECURITY P2-1)', async () => {
    await put('parts:open', 'ends with {', { nodeType: 'record' });
    await put('parts:close', '{> parts:x}}', { nodeType: 'record' });
    await put('parts:x', 'X');
    // Two literal bodies side by side, and a body ending in a brace before the includer's own brace.
    expect(await refusal(assembleBootPrompt(db, await input('{{> parts:open}}{{> parts:close}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:1');
    await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    expect(await refusal(assembleBootPrompt(db, await input('{{> parts:open}}{worker.name}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:1');
    await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    expect(await refusal(assembleBootPrompt(db, await input('x {{> parts:close}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:3');
  });

  it('a compile that places a literal body and switches delimiters refuses at the literal include (Lorenzo, LOCAL F1)', async () => {
    // Filled at bind under the new delimiters, the record's text would act after all.
    await put('parts:rec', 'hi <%worker.name%> and <%#x%>y<%/x%>', { nodeType: 'record' });
    await put('parts:delims', '{{=<% %>=}}');
    expect(await refusal(assembleBootPrompt(db, await input('{{=<% %>=}}\nA {{> parts:rec}} B')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@2:3');
    await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    // The switch may come from a part, and after the literal include.
    expect(await refusal(assembleBootPrompt(db, await input('A {{> parts:rec}} B\n{{> parts:delims}}')))).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:3');
    await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    // Mustache takes whitespace after the opening tag, so a spaced switch is a switch too (Ruth, SECURITY P2-1 at a97ff58c).
    for (const open of ['{{ =', '{{\n=', '{{\t=']) {
      expect(await refusal(assembleBootPrompt(db, await input(`${open}<% %>=}}\nA {{> parts:rec}} B`)))).toBe(
        'BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@' + (open.includes('\n') ? '3:3' : '2:3'),
      );
      await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    }
    // Control: the same switch with no literal include compiles.
    await put('parts:info', 'hi <%worker.name%>');
    expect((await assembleBootPrompt(db, await input('{{=<% %>=}}\n{{> parts:info}}'))).text).toBe('{{=<% %>=}}\nhi <%worker.name%>');
  });

  it('the compiled text is judged by the template parser: any delimiter pair, any depth, an include inside a tag (#9015 reviews at a97ff58c)', async () => {
    const at = async (source: string) => {
      const code = await refusal(assembleBootPrompt(db, await input(source)));
      await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
      return code;
    };
    await put('parts:rec', 'hi [[worker.name]]', { nodeType: 'record' });
    await put('parts:plain', 'plain', { nodeType: 'record' });
    await put('parts:word', 'worker.name', { nodeType: 'record' });
    await put('parts:delims', '{{=[[ ]]=}}');
    await put('parts:outer', 'o {{> parts:delims}}');
    // Another delimiter pair (Lorenzo F3), and a switch two includes deep (Anita F2).
    expect(await at('{{=[[ ]]=}}\nA {{> parts:rec}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@2:3');
    expect(await at('A {{> parts:rec}}\n{{> parts:outer}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:3');
    // The delimiter refusal names the first literal include, not a later one (Anita F1, Lorenzo F3).
    expect(await at('{{=[[ ]]=}}\nA {{> parts:plain}} {{> parts:rec}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@2:3');
    // A literal include placed inside a tag, an opening or a closing one, would be read as the tag's name (Lorenzo F2).
    expect(await at('A {{ {{> parts:word}} }}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:6');
    expect(await at('{{> parts:plain}} {{#worker.name}}x{{/ {{> parts:word}} }}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:40');
    // Text that does not parse, beside a literal include, is refused rather than guessed at.
    expect(await at('{{#worker.name}} {{> parts:plain}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:18');
    // Inside a section the walk goes on: a nested switch, a nested tag over a body (Ruth P3-1, Anita F2 at 5f6e8cae).
    expect(await at('{{#x}}{{=[[ ]]=}}[[/x]] {{> parts:plain}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:25');
    expect(await at('{{#x}}{{ {{> parts:word}} }}{{/x}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:10');
    // A tag that takes a single character of a body's edge (Ruth P3-1).
    await put('parts:brace', '} tail', { nodeType: 'record' });
    expect(await at('A {{{worker.name}}{{> parts:brace}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:19');
    // #9101 item 3: a body that begins on the LAST brace of a section's closing tag overlaps it (`closeEnd + 2`; `+ 1` would not).
    expect(await at('{{#x}}y{{/x}{{> parts:brace}}')).toBe('BOOT_PROMPT_INCLUDE_LITERAL_TEMPLATE@1:13');
    // Control: a body right after a tag and right before one does not overlap it (Anita F3).
    expect((await assembleBootPrompt(db, await input('{{worker.name}}{{> parts:plain}}{{worker.name}}'))).text).toBe(
      '{{worker.name}}plain{{worker.name}}',
    );
    await db.node.deleteMany({ where: { memoryId: mem, loc: 'boot:source' } });
    // Control: a literal include between tags and inside a section stays text, and compiles.
    expect((await assembleBootPrompt(db, await input('{{worker.name}} {{#x}}{{> parts:word}}{{/x}}'))).text).toBe(
      '{{worker.name}} {{#x}}worker.name{{/x}}',
    );
  });

  it('the parse keeps nothing: the shared Mustache template cache does not grow (#40; Ruth P2-2, Anita F1 at 5f6e8cae)', async () => {
    const cache = (Mustache as unknown as { templateCache?: { _cache?: Record<string, unknown> } }).templateCache;
    cache?._cache && Object.keys(cache._cache).forEach((k) => delete cache._cache![k]);
    const marker = `marker-${Date.now()}`;
    await put('parts:plain', 'plain', { nodeType: 'record' });
    expect((await assembleBootPrompt(db, await input(`${marker} {{worker.name}} {{> parts:plain}}`))).text).toBe(`${marker} {{worker.name}} plain`);
    expect(Object.keys(cache?._cache ?? {}).filter((k) => k.includes(marker))).toEqual([]);
  });

  it('control: a literal node with no template syntax is placed as stored, and an info part still expands', async () => {
    await put('parts:b', 'B');
    await put('parts:rec', 'plain record text', { nodeType: 'record' });
    await put('parts:tpl', '[{{> parts:b}} {{worker.name}}]');
    const plan = await assembleBootPrompt(db, await input('{{> parts:rec}} {{> parts:tpl}}'));
    expect(plan.text).toBe('plain record text [B {{worker.name}}]');
  });
});
