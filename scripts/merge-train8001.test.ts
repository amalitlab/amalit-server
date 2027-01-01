/**
 * #8001 (follow-up of #7994, refs #5976): `recordInputs` refuses a push receipt that carries a `diagnostic` or `historical` key
 * with ANY value, and `readKeptReceipt` compares the verified PR lists by value, not by the key order of their JSON text.
 * Each pin names the mutant it kills. Fakes only: no remote, no credential, no push.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module
import { pushTrain, PUSH_STATE_FILE } from './merge-train-push.mjs';
// @ts-expect-error plain .mjs module
import { recordInputs } from './merge-train.mjs';
import { HEAD, testResult, pushReceipt, makeWorld, cleanWorlds } from './merge-train-receipt-fixtures';

afterEach(() => cleanWorlds());

describe('#8001 recordInputs: a diagnostic or historical key on the push receipt, of any value, is refused', () => {
  const result = testResult();
  // Kills: `receipt.diagnostic === true` (the main rule), a truthiness test (`"false"` and `"true"` are truthy, `0` and `""` are not), and a test of one key only.
  const ODD = [['"true"', 'true'], ['1', 1], ['"yes"', 'yes'], ['"false"', 'false'], ['0', 0], ['the empty string', ''], ['null', null], ['an object', {}], ['false', false], ['true', true]] as const;
  it.each(ODD.flatMap(([label, value]) => [[`diagnostic: ${label}`, { diagnostic: value }], [`historical: ${label}`, { historical: value }]] as const))(
    'refuses a receipt with %s',
    (_label, over) => { expect(() => recordInputs(result, pushReceipt(over), 'sig')).toThrow(/invalid test result or push receipt/); },
  );
  it('refuses a receipt with both keys', () => {
    expect(() => recordInputs(result, pushReceipt({ diagnostic: 'no', historical: 'no' }), 'sig')).toThrow(/invalid test result or push receipt/);
  });
  // Kills: a rule that refuses everything (the passing path stays).
  it('still accepts the receipt pushTrain writes, which has neither key', () => {
    const receipt = pushReceipt();
    expect('diagnostic' in receipt || 'historical' in receipt).toBe(false);
    expect(recordInputs(result, receipt, 'sig')).toMatchObject({ head: HEAD, prs: [42] });
  });
});

describe('#8001 readKeptReceipt: the verified PR lists are compared by value', () => {
  /** The receipt a push wrote, rewritten with the keys of each PR object (and of the receipt) in the reverse order. */
  const reversed = (r: Record<string, unknown>) => {
    const flip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).reverse());
    return flip({ ...r, prs: (r.prs as Record<string, unknown>[]).map(flip) });
  };
  // Kills: the `JSON.stringify` comparison (a receipt with its keys in another order is replaced, losing its push history).
  it('keeps a receipt of the same batch whose PR objects list their keys in another order', async () => {
    const w = makeWorld(); w.set('pushExit', 1);
    await pushTrain({ ...w.options, push: true });
    const written = JSON.parse(readFileSync(join(w.dir, PUSH_STATE_FILE), 'utf8'));
    const text = JSON.stringify(reversed(written));
    expect(text).not.toBe(JSON.stringify(written));
    writeFileSync(join(w.dir, PUSH_STATE_FILE), text);
    const r = await pushTrain({ ...w.options, verifyOnly: true, now: () => new Date('2026-12-03T10:00:00Z') });
    expect(readFileSync(join(w.dir, PUSH_STATE_FILE), 'utf8')).toBe(text);
    expect(r).toMatchObject({ pushExitCode: 1, verified: true, status: 'PUSHED' });
    expect(w.pushes()).toHaveLength(1);
  });
  // Kills: a comparison that looks at the numbers only, at the lengths only, or ignores the order of the list.
  it.each([
    ['another head', (prs: Record<string, unknown>[]) => [{ ...prs[0], head: 'e'.repeat(40) }]],
    ['another number', (prs: Record<string, unknown>[]) => [{ ...prs[0], number: 43 }]],
    ['an extra PR', (prs: Record<string, unknown>[]) => [...prs, { ...prs[0], number: 43 }]],
    ['no PR', () => []],
  ])('replaces a receipt whose PR list has %s', async (_label, change) => {
    const w = makeWorld();
    await pushTrain({ ...w.options, push: true });
    const written = JSON.parse(readFileSync(join(w.dir, PUSH_STATE_FILE), 'utf8'));
    writeFileSync(join(w.dir, PUSH_STATE_FILE), JSON.stringify({ ...written, pushedAt: '2020-01-01T00:00:00.000Z', prs: change(written.prs) }));
    w.set('main', HEAD);
    await pushTrain({ ...w.options, verifyOnly: true });
    expect(JSON.parse(readFileSync(join(w.dir, PUSH_STATE_FILE), 'utf8'))).toMatchObject({ recovered: true, pushedAt: '2026-12-03T08:28:00.000Z' });
  });
});
