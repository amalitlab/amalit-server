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

const OLD = [...FORMER_ORG_ROOTS.keys()][0]!;
const NEW = FORMER_ORG_ROOTS.get(OLD)!;
const mem = (id: string, name: string) => ({ id, name, urn: `${NEW}:${name}`, alias: null, loc: `${NEW}:${name}`, description: null });
const READABLE = [mem('1', 'alpha'), mem('2', 'beta'), mem('3', 'gamma')];
const ids = (hint: string) => rankByHint(READABLE, hint).map((m) => m.id);

describe('#9971 hintInCurrentForm only ranks', () => {
  it.each([
    // [hint, its current form, the ids it ranks]
    ['alpha', 'alpha', ['1']],
    [`${OLD}:alpha`, `${NEW}:alpha`, ['1']],
    [`  ${OLD}:beta\t`, `  ${NEW}:beta\t`, ['2']],
    [' alpha\t', ' alpha\t', ['1']],
    [`${NEW}:secret`, `${NEW}:secret`, []],
    [`${OLD}:secret`, `${NEW}:secret`, []],
    ['zzz', 'zzz', []],
    ['   ', '   ', []],
  ] as const)('%j reads as %j and ranks %j', (hint, current, expected) => {
    expect(hintInCurrentForm(hint)).toBe(current);
    expect(ids(hintInCurrentForm(hint))).toEqual(expected);
  });

  it('a hint naming a memory the caller cannot read finds nothing, in either root form, and no hint ranks outside the readable set', () => {
    for (const hint of [`${NEW}:secret`, `${OLD}:secret`, `${OLD}:`, 'x'.repeat(5000), `${OLD}:alpha:${OLD}:beta`]) {
      for (const id of ids(hintInCurrentForm(hint))) expect(READABLE.map((m) => m.id)).toContain(id);
    }
  });

  it('the mapping only restates the root: the former and the current form of a hint rank the same memories', () => {
    for (const name of ['alpha', 'beta', 'gamma', 'secret']) expect(ids(hintInCurrentForm(`${OLD}:${name}`))).toEqual(ids(`${NEW}:${name}`));
  });
});
