/**
 * #8498 P3-3: `pre8231SigningSql` reverses #8231's widening only inside `payload_version IN (...)` lists, and says so loudly when
 * a file does not look as the caller expects.
 */
import { describe, expect, it } from 'vitest';
import { pre8231SigningSql } from './pre8231SigningSql.js';

const FOUR = "AND payload_version IN ('hadron-grant-signature-v1','hadron-grant-selection-signature-v1','amalit-grant-signature-v1','amalit-grant-selection-signature-v1')";
const PAIR = "((selection_id IS NULL) = (payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1')))";

describe('pre8231SigningSql', () => {
  it('drops the amalit tags from each list, and turns the one-grant pair back into an equality', () => {
    expect(pre8231SigningSql(`${FOUR}\n${PAIR}`, 2)).toBe(
      "AND payload_version IN ('hadron-grant-signature-v1','hadron-grant-selection-signature-v1')\n"
      + "((selection_id IS NULL) = (payload_version = 'hadron-grant-signature-v1'))");
  });
  it('refuses a file with a different number of lists than the caller expects', () => {
    expect(() => pre8231SigningSql(FOUR, 2)).toThrow(/expected 2 payload_version lists, found 1/);
    expect(() => pre8231SigningSql(`${FOUR}\n${PAIR}`, 1)).toThrow(/expected 1 payload_version lists, found 2/);
  });
  it('does not strip an amalit tag used outside a list: it throws instead, so the parity test cannot pass on it', () => {
    const later = `${FOUR}\n-- a legitimate later use: ,'amalit-grant-selection-signature-v1' stays`;
    expect(() => pre8231SigningSql(later, 1)).toThrow(/amalit- tag is left outside a payload_version list/);
  });
});
