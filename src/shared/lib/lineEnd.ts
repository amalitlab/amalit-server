/**
 * The line-end rule of the Markdown code masks: a line ends at CRLF, LF or a lone CR, as every Markdown reader
 * (CommonMark, markdown-it, marked) reads it. The end belongs to no line, so a carriage return never keeps a
 * fence line from being one.
 */
export const LINE_END = /\r\n|\n|\r/g;

/** A line's text without its CR: for a reader that splits on LF alone and must not see the CR of a CRLF end. */
export const withoutLineEndCr = (line: string): string => (line.endsWith('\r') ? line.slice(0, -1) : line);

/** `text` as its lines and the end of each (the last line's end is `''`); the lines and ends together are `text`, so offsets line up. */
export function splitLinesKeepingEnds(text: string): { lines: string[]; ends: string[] } {
  const lines: string[] = [];
  const ends: string[] = [];
  let from = 0;
  for (const m of text.matchAll(LINE_END)) {
    lines.push(text.slice(from, m.index));
    ends.push(m[0]);
    from = m.index + m[0].length;
  }
  lines.push(text.slice(from));
  ends.push('');
  return { lines, ends };
}
