/** Test seam (hadron-internal#153): how many characters the body-end pass's forward searches read since the last reset. */
let charsRead = 0;
export const charsReadForTests = (): number => charsRead;
export const resetCharsReadForTests = (): void => { charsRead = 0; };
/** A search of a text of `length` characters from `from` that found `at` (-1 for none). */
export const countRead = (length: number, from: number, at: number): number => { charsRead += (at === -1 ? length : at) - from + 1; return at; };
