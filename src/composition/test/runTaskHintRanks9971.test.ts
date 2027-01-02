/**
 * #9971 (#9440 LOCAL P3; BLIND P2-1): `hintInCurrentForm` only RANKS. What it returns is compared as text against memories the
 * caller can already read (`rankByHint` over the readable candidates), so a hint can narrow or empty that list and never reach a
 * memory outside it. Each row asserts the function's own output (only the former root is rewritten, the whitespace is kept) and the
 * exact ids that ranking yields, so a `hintInCurrentForm` that returned one fixed string, or stripped the whitespace, turns a row red.
 */
import { describe, expect, it } from 'vitest';
import { hintInCurrentForm } from '../mcp/runTools.js';
import { rankByHint } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { FORMER_ORG_ROOTS } from '../../shared/lib/urnScheme.js';

// #10042 F10: the list must hold a former root, or `OLD` is undefined and every row below compares `undefined:` with itself.
const FORMER = [...FORMER_ORG_ROOTS.entries()];
const [OLD, NEW] = FORMER[0] ?? ['', ''];
const LONG = 'x'.repeat(5000);
const mem = (id: string, name: string) => ({ id, name, urn: `${NEW}:${name}`, alias: null, loc: `${NEW}:${name}`, description: null });
const READABLE = [mem('1', 'alpha'), mem('2', 'beta'), mem('3', 'gamma')];
const ids = (hint: string) => rankByHint(READABLE, hint).map((m) => m.id);

describe('#9971 hintInCurrentForm only ranks', () => {
  it('the former-root list is not empty, so the rows below compare a real former root with its current one (#10042 F10)', () => {
    expect(FORMER.length).toBeGreaterThan(0);
    expect(OLD).not.toBe('');
    expect(NEW).not.toBe(OLD);
  });

  // #10042 N4 and F10: every hint is a named row with its exact current form and the exact ids it ranks, the bare former root, the
  // 5,000-character hint and the double root included, so none is judged only by "ranks inside the readable set".
  it.each([
    // [name, hint, its current form, the ids it ranks]
    ['a bare name', 'alpha', 'alpha', ['1']],
    ['a name under the former root', `${OLD}:alpha`, `${NEW}:alpha`, ['1']],
    ['whitespace around a former-root name is kept', `  ${OLD}:beta\t`, `  ${NEW}:beta\t`, ['2']],
    ['whitespace around a bare name is kept', ' alpha\t', ' alpha\t', ['1']],
    ['an unreadable memory under the current root', `${NEW}:secret`, `${NEW}:secret`, []],
    ['an unreadable memory under the former root', `${OLD}:secret`, `${NEW}:secret`, []],
    ['the former root alone', `${OLD}:`, `${NEW}:`, ['1', '2', '3']],
    ['a 5,000-character hint', LONG, LONG, []],
    ['two former roots in one hint (only the first is restated)', `${OLD}:alpha:${OLD}:beta`, `${NEW}:alpha:${OLD}:beta`, []],
    ['no match', 'zzz', 'zzz', []],
    ['blank', '   ', '   ', []],
  ] as const)('%s', (_name, hint, current, expected) => {
    expect(hintInCurrentForm(hint)).toBe(current);
    expect(ids(hintInCurrentForm(hint))).toEqual(expected);
  });

  it('the mapping only restates the root: the former and the current form of a hint rank the same memories', () => {
    for (const name of ['alpha', 'beta', 'gamma', 'secret']) expect(ids(hintInCurrentForm(`${OLD}:${name}`))).toEqual(ids(`${NEW}:${name}`));
  });
});
