/**
 * #6999 (follow-up of #6975, #6733): the `<div/x<…` un-blocking in `firstUnterminated` (`startsBlock`) is only for a type 6 name
 * (`BLOCK6_NAMES.has(name)`). A type 1 name such as `pre` followed by `/x<` keeps main's reading, which this file pins. Without the guard the
 * four bodies below come out differently (the walk reads on as it does for `<div/x<`), and no other test in the folder notices.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

describe('#6999 a type 1 name before `/x<` is not un-blocked like a type 6 name', () => {
  it.each([
    ['<pre/x<textarea></style></div>```<b><!<script>', '<pre/x&lt;textarea></style></div>```<b><!<script>'],
    ['<pre/x<script><p><!<script></<script>', '&lt;pre/x&lt;script><p><!&lt;script></&lt;script>'],
    ['<pre/x<div>> <!----><!<style>', '&lt;pre/x<div>> <!----><!&lt;style>'],
    ['<pre/x<textarea>a</textarea> <!<script>', '<pre/x<textarea>a</textarea> <!<script>'],
  ])('keeps main\'s output for %j', (body, expected) => {
    expect(neutraliseBodyEnd(body)).toBe(expected);
  });
});
