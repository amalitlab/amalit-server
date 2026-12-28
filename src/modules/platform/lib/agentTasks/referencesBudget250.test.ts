/** hadron-internal#250 item 1: a node reference the URN-text budget refuses is that refusal, not "wrong form" (false). */
import { describe, expect, it } from 'vitest';
import { UrnTextBudgetError, withUrnTextBudget } from '../../../../shared/lib/urnTextBudget.js';
import { targetHasKindForm } from './references.js';

describe('targetHasKindForm under the URN-text budget (#250)', () => {
  it('refuses a node target that passes the budget instead of answering false', () => {
    expect(() => withUrnTextBudget(30, () => targetHasKindForm('node', `hrn:node:acme:docs:${'a'.repeat(200)}`))).toThrow(UrnTextBudgetError);
  });
  it('answers a target inside the budget as before', () => {
    expect(withUrnTextBudget(1000, () => targetHasKindForm('node', 'hrn:node:acme:docs:intro'))).toBe(true);
    expect(withUrnTextBudget(1000, () => targetHasKindForm('node', 'hrn:node:acme'))).toBe(false);
  });
});
