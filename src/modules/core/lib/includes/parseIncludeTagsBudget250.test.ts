/** hadron-internal#250 item 1: an include target that the URN-text budget refuses is answered as that refusal, not as a syntax error. */
import { describe, expect, it } from 'vitest';
import { UrnTextBudgetError, withUrnTextBudget } from '../../../../shared/lib/urnTextBudget.js';
import { IncludeSyntaxError, parseIncludeTags } from './parseIncludeTags.js';

const tag = (loc: string): string => `{{> hrn:node:acme:docs:${loc}}}`;

describe('parseIncludeTags under the URN-text budget (#250)', () => {
  it('a target the budget refuses is the budget\'s refusal, not "target is not a valid node URN"', () => {
    expect(() => withUrnTextBudget(30, () => parseIncludeTags(tag('a'.repeat(200))))).toThrow(UrnTextBudgetError);
  });
  it('a target inside the budget still parses, and a malformed one is still a syntax error', () => {
    expect(withUrnTextBudget(1000, () => parseIncludeTags(tag('intro')))).toHaveLength(1);
    expect(() => withUrnTextBudget(1000, () => parseIncludeTags('{{> hrn:node:acme}}'))).toThrow(IncludeSyntaxError);
  });
});
