/**
 * The line-end builders of the fenced-example pins (hadron-internal#97), shared by core's
 * `lib/includes/fencedExampleLineEnds.test.ts` and platform's `lib/bootCompile/fencedExampleLineEnds.test.ts` (#10103).
 * Pure string builders: this file imports no module's source.
 */
export const ENDINGS: Array<[string, string]> = [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r'], ['mixed', 'mixed']];
/** The lines joined with `end`; `mixed` takes LF, CRLF and a lone CR in turn (never two ends that fuse into one). */
export const join = (lines: string[], end: string): string =>
  end === 'mixed' ? lines.reduce((acc, line, i) => acc + (i === 0 ? '' : ['\n', '\r\n', '\r'][i % 3]!) + line, '') : lines.join(end);
/** A fenced example that holds a blank line, then a tag the reader must not expand. */
export const fenced = (end: string): string => join(['# Title', '```', 'example', '', '{{> parts:b }}', '```', 'after'], end);
/** The same, with the tag outside any fence: the control, so a reader that expands nothing is not read as right. */
export const live = (end: string): string => join(['# Title', '{{> parts:b }}', 'after'], end);
export const lf = (text: string): string => text.replace(/\r\n|\r/g, '\n');
