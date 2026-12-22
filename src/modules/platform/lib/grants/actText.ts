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
 * What {@link isActText} refuses, in words, for the two texts that tell a caller (GraphQL `CreateGrantInput.values`, the MCP
 * `hadron_create_grant` `values`; #7742 item 3). The MCP text interpolates this sentence; the SDL text repeats it as a literal, because
 * typeDefs.ts must not import this file (the SDL export's import closure, scripts/sdl-export-files.txt, is what hadron-cli builds from).
 * typeDefs.actTextWords7742.test.ts pins that BOTH texts contain it character for character, and that each group it names is refused by
 * {@link isActText} while the characters next to those groups are not. Never the bare "no invisible character": some characters that
 * can show nothing are admitted and shown to the signer as escapes.
 */
export const ACT_TEXT_REFUSED_WORDS =
  'no control character but a line feed (so no tab), no lone surrogate, no line or paragraph separator (U+2028, U+2029), no interlinear annotation mark (U+FFF9 to U+FFFB), no default-ignorable character (an invisible or direction-changing one), and no private-use or unassigned code point';

/**
 * What the words may not hold: every control character but a line feed (so no tab and no carriage return), the line and paragraph
 * separators, the interlinear annotation marks, a lone surrogate, every character Unicode calls default-ignorable (invisible or
 * direction-changing), every private-use code point (`Co`) and every one unassigned in this runtime's Unicode version (`Cn`,
 * noncharacters such as U+FDD0 and U+FFFF included): a font may draw those as nothing or as a placeholder box (#7736; Holger QUU
 * `refuse`, 2026-12-21; cor:acl:140:02). Stricter than a use's note (recordUse.ts), which admits a tab, a carriage return and four invisible characters.
 */
const REFUSED = /[\p{Cs}\p{Co}\p{Cn}\u2028\u2029\ufff9-\ufffb\p{Default_Ignorable_Code_Point}]|(?!\n)\p{Cc}/u;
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
 * One character the signer could see as empty space: white space but a line feed (written `\n`); every format character (`Cf`: whether one
 * draws anything depends on the font and on its neighbours, so none is trusted to); and the others that draw nothing: blank braille, U+FFFC
 * (object replacement), U+13441 and U+13442 (hieroglyph blanks), U+16FE4 (Khitan filler) and U+1D159 (null notehead). About how the words
 * are SHOWN only; {@link isActText} decides which are admitted.
 */
const BLANK = '(?!\\n)[\\s\\p{Cf}\\u2800\\ufffc\\u{13441}\\u{13442}\\u{16fe4}\\u{1d159}]';
const SEEN = `(?!${BLANK})[^]`;
/** In this order: a lone ordinary space between two seen characters; an escaped character; a run of one blank. */
const SHOWN = new RegExp(`(?<=${SEEN}) (?=${SEEN})|[\\\\"\\n]|(${BLANK})\\1*`, 'gu');

/**
 * The words as the signer reads them, as data: between double quotes, a backslash as `\\`, a double quote as `\"`, a line feed as `\n`,
 * and every blank but a lone ordinary space between two seen characters as `\u{2800}`, a run of one blank as `\u{2800 x1900}`: with its
 * count. So padding never looks like empty space or like the end of the words. (Long words can still need scrolling, as visible text.)
 * So the only unescaped double quote is the closing one, no character of the words can end the quoted part or start a new line of the
 * platform's own text, and the exact words can be read back (no two different words are written the same). For {@link isActText} words
 * only. Display only: the stored, signed and compared words are untouched.
 */
export function quoteActText(words: string): string {
  return `"${words.replace(SHOWN, (c: string, blank?: string) => {
    if (blank !== undefined) {
      const hex = blank.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
      const count = c.length / blank.length;
      return `\\u{${hex}${count > 1 ? ` x${count}` : ''}}`;
    }
    return c === ' ' ? c : c === '\n' ? '\\n' : `\\${c}`;
  })}"`;
}
