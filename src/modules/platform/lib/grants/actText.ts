/**
 * #6406 (hrn:node:hadronmemory.com:specs:cor:acl:140:02 "The described act"; Holger QPS A, 2026-12-16): the words of a described act,
 * the value of `act.described`'s one parameter (type `act-text`). THE one definition of which words are admitted, asked by the create
 * core (create.ts), the cover check (cover.ts, both spellings) and the sentence the signer reads (summary.ts), and the one way those
 * words are quoted in that sentence. Pure: no database, no clock, no locale.
 *
 * The words ARE the permission, so the signer must see every character of them: words that hold one the signer could not see are
 * refused, never repaired. They are stored, signed and compared exactly as written, with no trimming and no Unicode normalization, and
 * nothing in them (an id, an address) is ever looked up.
 */

export const DESCRIBED_ACT_ACTION = 'act.described';
export const ACT_TEXT_TYPE = 'act-text';
/** The bound of the words, in Unicode code points. */
export const ACT_TEXT_MAX_CHARACTERS = 2000;

/**
 * What the words may not hold: every control character but a line feed (so no tab and no carriage return), the line and paragraph
 * separators, the interlinear annotation marks, a lone surrogate, and every character Unicode calls default-ignorable (invisible or
 * direction-changing). Stricter than a use's note (recordUse.ts), which admits a tab, a carriage return and four invisible characters.
 */
const REFUSED = /[\p{Cs}\u2028\u2029\ufff9-\ufffb\p{Default_Ignorable_Code_Point}]|(?!\n)\p{Cc}/u;
/** White space and U+2800 (blank braille, a visible-class character that shows nothing). */
const BLANKS = /[\s\u2800]/gu;

/** The words as a grant may carry them: one string of 1 to 2,000 code points, not blank, not only `*`, nothing {@link REFUSED} names. */
export function isActText(value: unknown): value is string {
  // The UTF-16 length bounds the work before the code points are counted.
  if (typeof value !== 'string' || value.length > ACT_TEXT_MAX_CHARACTERS * 2 || REFUSED.test(value)) return false;
  const shown = value.replace(BLANKS, '');
  // `*` means "anything" to every reader of a grant; blanks around it change nothing. Inside a sentence it is ordinary text.
  if (shown === '' || shown === '*') return false;
  return Array.from(value).length <= ACT_TEXT_MAX_CHARACTERS;
}

/**
 * The words as the signer reads them, as data: between double quotes, a backslash as `\\`, a double quote as `\"`, a line feed as `\n`.
 * So the only unescaped double quote is the closing one, no character of the words can end the quoted part or start a new line of the
 * platform's own text, and the exact words can be read back (no two different words are written the same). For {@link isActText} words only.
 */
export function quoteActText(words: string): string {
  return `"${words.replace(/[\\"\n]/g, (c) => (c === '\n' ? '\\n' : `\\${c}`))}"`;
}
