/**
 * #6999 (follow-up of #6975, #6733): the `<div/x<…` un-blocking in `firstUnterminated` (`startsBlock`) is only for a type 6 name
 * (`BLOCK6_NAMES.has(name)`). A type 1 name such as `pre` followed by `/x<` is not un-blocked: it opens its block as it always did.
 *
 * Each row pairs a `pre` body with its `div` twin (same text, only the tag name differs). Reading the expected strings: the `<pre/x<…`
 * tag still opens a type 1 block, so the walk treats what follows as the block's raw content and the neutraliser escapes at a different
 * place than for `div`, where the `/x<` un-blocks the tag and the walk reads on. The `div` column is the type 6 behaviour from #6975,
 * pinned here only as the contrast: the two columns must differ on every row.
 *
 * Mutation proof (recorded in the PR): deleting `BLOCK6_NAMES.has(name) &&` from `startsBlock` makes all four `pre` rows fail.
 * Only `pre` is pinned: the other type 1 names (`script`, `style`, `textarea`) share the same `TYPE1_NAMES` branch.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

describe('#6999 a type 1 name before `/x<` is not un-blocked like a type 6 name', () => {
  it.each([
    ['<textarea></style></div>```<b><!<script>', '<pre/x&lt;textarea></style></div>```<b><!<script>', '<div/x&lt;textarea></style></div>```<b><!&lt;script>'],
    ['<script><p><!<script></<script>', '&lt;pre/x&lt;script><p><!&lt;script></&lt;script>', '<div/x&lt;script><p><!&lt;script></&lt;script>'],
    ['<div>> <!----><!<style>', '&lt;pre/x<div>> <!----><!&lt;style>', '<div/x<div>> <!----><!&lt;style>'],
    ['<textarea>a</textarea> <!<script>', '<pre/x<textarea>a</textarea> <!<script>', '<div/x<textarea>a</textarea> <!&lt;script>'],
  ])('pre/x< %j keeps the type 1 reading, unlike div/x<', (tail, preExpected, divExpected) => {
    const pre = neutraliseBodyEnd(`<pre/x${tail}`);
    const div = neutraliseBodyEnd(`<div/x${tail}`);
    expect(pre).toBe(preExpected);
    expect(div).toBe(divExpected);
    expect(pre).not.toBe(div);
  });
});
