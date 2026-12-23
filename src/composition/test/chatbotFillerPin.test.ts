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
import { clearRegisters, codeWithoutComments, filledSlots } from '../../shared/test/fillerPins.js';
import { fillChatbotForTests } from '../../modules/chatbot/test/fill.js';
import { chatbotContainerParents } from '../../modules/chatbot/lib/containerParents.js';

const readSource = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
let restore: (() => void) | null = null;
afterEach(() => {
  // Cleared before it runs, so a restore that throws is not run a second time by the next test's afterEach.
  const run = restore;
  restore = null;
  run?.();
});

describe('chatbot registers its own test fillers (#6897)', () => {
  const setupCode = codeWithoutComments(readSource('./fillAboveCore.ts'));
  const fillFileCode = codeWithoutComments(readSource('../../modules/chatbot/test/fill.ts'));

  it('chatbot fills exactly containerParents, under its own name, and nothing else', () => {
    restore = clearRegisters([coreNeeds]);
    fillChatbotForTests();
    expect(filledSlots([coreNeeds])).toEqual([{ at: 'core.containerParents', providers: ['chatbot'] }]);
  });

  it("the slot answers chatbot's own record", () => {
    restore = clearRegisters([coreNeeds]);
    fillChatbotForTests();
    expect(coreNeeds.use('containerParents')()).toBe(chatbotContainerParents);
  });

  it('a second fill changes nothing: `provide` by the same provider replaces its own function, never adds one', () => {
    restore = clearRegisters([coreNeeds]);
    fillChatbotForTests();
    fillChatbotForTests();
    expect(filledSlots([coreNeeds])).toEqual([{ at: 'core.containerParents', providers: ['chatbot'] }]);
  });

  it("fillAboveCore.ts fills none of chatbot's own slots, and calls chatbot's filler", () => {
    // Any `<name>.provide(<slot>, 'chatbot', ...)`, whatever the register is called.
    expect(setupCode).not.toMatch(/\.provide\(\s*['"][A-Za-z]+['"]\s*,\s*['"]chatbot['"]/);
    // No order is pinned: the slot has one provider, so where this call sits changes no result.
    expect(setupCode).toContain('fillChatbotForTests();');
  });

  it('chatbot/test/fill.ts imports no module above platform, on any line of any import form', () => {
    const abovePlatform = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(proj|team|analytics|billing|fed|tools\/gh|composition)\//g;
    expect(fillFileCode.match(abovePlatform) ?? []).toEqual([]);
  });
});
