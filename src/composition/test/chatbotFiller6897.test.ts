/**
 * hadron-server#6897, PR 3e: a filler belongs to the module that PROVIDES it. What `chatbot` provides to `core` (the
 * answer slot `containerParents`) is filled in `src/modules/chatbot/test/fill.ts`, not in the composition's
 * `fillAboveCore.ts`.
 *
 * The slot pins fill on a cleared register, so none depends on the setup file having run. Two pins read source text,
 * because they are about where a file puts a call or an import; they strip comments first.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { fillChatbotForTests } from '../../modules/chatbot/test/fill.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';

const readSource = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** The code of a file without its comments, so a comment naming a call or an import never counts as one. */
const codeOf = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

const filled = (): Array<{ slot: string; providers: string[] }> =>
  Object.entries(coreNeeds.providers()).filter(([, p]) => p.length > 0).map(([slot, providers]) => ({ slot, providers }));

describe('chatbot registers its own test fillers (#6897)', () => {
  const above = codeOf(readSource('./fillAboveCore.ts'));
  const own = codeOf(readSource('../../modules/chatbot/test/fill.ts'));

  it('chatbot fills exactly containerParents, under its own name, and nothing else', () => {
    restore = coreNeeds.clearForTests();
    fillChatbotForTests();
    expect(filled()).toEqual([{ slot: 'containerParents', providers: ['chatbot'] }]);
  });

  it("the slot answers chatbot's own record", () => {
    restore = coreNeeds.clearForTests();
    fillChatbotForTests();
    expect(coreNeeds.use('containerParents')()).toBe(chatbotContainerParents);
  });

  it('a second fill changes nothing: `provide` by the same provider replaces its own function, never adds one', () => {
    restore = coreNeeds.clearForTests();
    fillChatbotForTests();
    fillChatbotForTests();
    expect(filled()).toEqual([{ slot: 'containerParents', providers: ['chatbot'] }]);
  });

  it("fillAboveCore.ts fills none of chatbot's own slots, and calls chatbot's filler", () => {
    // Any `<name>.provide(<slot>, 'chatbot', ...)`, whatever the register is called.
    expect(above).not.toMatch(/\.provide\(\s*['"][A-Za-z]+['"]\s*,\s*['"]chatbot['"]/);
    // No order is pinned: the slot has one provider, so where this call sits changes no result.
    expect(above).toContain('fillChatbotForTests();');
  });

  it('chatbot/test/fill.ts imports no module above platform, on any line of any import form', () => {
    const abovePlatform = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(proj|team|analytics|billing|fed|tools\/gh|composition)\//g;
    expect(own.match(abovePlatform) ?? []).toEqual([]);
  });
});
