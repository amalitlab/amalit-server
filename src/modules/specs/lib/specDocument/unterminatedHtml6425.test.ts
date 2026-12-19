/**
 * #6425: marked reads a `<!` and a name that no blank follows as text when it is not at a line head (#5211). After a bare `<!` and a blank
 * line, the walk jumped to the `>` of the browser's bogus comment and left the `<style` of `#<!x<style>` as written; marked reads that line
 * afresh (the blank line ended the `<!` paragraph), keeps `<style>` live, and the anchor is lost. The walk now reads on after such a `<!`.
 */
import { describe, expect, it } from 'vitest';
import { neutraliseBodyEnd } from './unterminatedHtml.js';
import { losers } from '../../test/specDocumentDifferential.js';

describe('#6425 the body of the issue and its variants', () => {
  it.each([
    ['<!\n\n#<!x<style>', '<!\n\n#<!x&lt;style>'],
    ['<!\n\n#<!x<script>', '<!\n\n#<!x&lt;script>'],
    ['<!\n\n# <!x<style>', '<!\n\n# <!x&lt;style>'],
    ['<!\n\n a<!x<style>', '<!\n\n a<!x&lt;style>'],
    ['<!\n\nab<!x<style>', '<!\n\nab<!x&lt;style>'],
    ['<!\n\n#<!xy<style>', '<!\n\n#<!xy&lt;style>'],
    ['<!\r\n\r\n#<!x<style>', '<!\r\n\r\n#<!x&lt;style>'],
    ['<!\n \n#<!x<style>', '<!\n \n#<!x&lt;style>'],
  ])('loses the anchor in marked on main, keeps it in every reader now: %j', (body, written) => {
    expect(losers(body)).not.toEqual([]);
    const out = neutraliseBodyEnd(body);
    expect(out).toBe(written);
    expect(losers(out)).toEqual([]);
    expect(neutraliseBodyEnd(out)).toBe(out);
  });
});

describe('#6425 where the anchor already holds: nothing moves', () => {
  it.each([
    '<!\n\n<!x<style>',
    '<!x\n\n#<!x<style>',
    '<!\n\n#<!x<style></style>',
  ])('stays as written: %j', (body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});
