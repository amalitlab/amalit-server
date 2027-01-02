/**
 * #9975 (cor:spc:030:02 (b), Victor's design on the issue, Xenophon's gate) — the fence marked holds open (`F`) and the fence CommonMark and markdown-it hold
 * open (`G`), read line by line through a list item's fence and lazy lines, and the closers for a body that holds both open.
 *
 * What is pinned, in the order of the gate's acceptance:
 *  1. the three rows left of #9683, each with its exact closer and each reader asserted on its own;
 *  2. Elisa's 1,884 closer sequences on the three bodies, as written and after main's output: `F` and `G` against what the real readers hold open, as a test
 *     (no reader runs at write time), and the closer of the #9679 rule saving the anchor wherever both are open;
 *  3. the rows of Victor's table "which lines end an item in marked": each has a body where `F` is wrong without the rule, and marked itself agrees with `F`;
 *  4. the bodies the models give no answer for (the pass writes what main wrote), and a body with CRLF or bare CR line ends, read as its LF twin;
 *  5. the rest of the decision: both open and today's closer enough, nothing open (as written), only one open (as today), and a second run that writes nothing.
 */
import * as commonmark from 'commonmark';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import * as reference from '../../test/bodyEndReference.js';
import { closersForBoth, commonmarkFenceOpenAtEnd, markedFenceOpenAtEnd, neutraliseBodyEnd } from './unterminatedHtml.js';

const parser = new commonmark.Parser();
const html = new commonmark.HtmlRenderer();
const md = new MarkdownIt({ html: true });
const readers: Record<string, (source: string) => string> = {
  commonmark: (source) => html.render(parser.parse(source)),
  markdownIt: (source) => md.render(source),
  marked: (source) => marked.parse(source, { async: false }),
};
function keepsAnchor(body: string, render: (source: string) => string): boolean {
  const page = render(`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${page}</body></html>`);
  const a = document.getElementById('srv-a');
  return a !== null && a.tagName === 'A' && [...a.attributes].length === 1 &&
    a.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,template') === null &&
    (document.body.textContent ?? '').includes('Heading Z');
}
const losers = (body: string): string[] => Object.entries(readers).filter(([, render]) => !keepsAnchor(body, render)).map(([name]) => name);
const all = ['commonmark', 'markdownIt', 'marked'];
const quiet = (): void => undefined;

describe('#9975 the three rows of #9683: the closer for the fence each family holds open', () => {
  // [name, body, F (marked), G (CommonMark and markdown-it), the lines appended, what main appended (for the record), the readers main's output still loses]
  it.each<[string, string, string, string, string, string, string[]]>([
    [
      'row 1: the four-backtick line ends the item and opens a fence, a run with a tilde closes it, the next run of five opens F',
      '- a\n  ~~~\n````\n  `````~\n  `````  \n```', '`````', '```', '`````', '```', ['marked'],
    ],
    [
      'row 2: the line of two backticks ends the item (the line before it is a fence run), the last line opens F and is G too',
      '```\n `````~\n- i\n  ```\n``\n```', '```', '```', '```', '`````~\n`````', ['marked'],
    ],
    [
      'row 3: `<x>y` ends the item, so `~~~` opens at the top level in marked; CommonMark holds the four backticks open',
      '- a\n<x>y\n  ~~~\n````', '~~~', '````', '````\n~~~x\n~~~', '~~~~', ['commonmark', 'markdownIt'],
    ],
  ])('%s', (_name, body, f, g, appended, mainAppended, mainLost) => {
    expect(losers(body)).toEqual(all);
    // The output first: on main the pass writes `mainAppended`, and the readers it lists still lose the anchor.
    const out = neutraliseBodyEnd(body, quiet);
    expect(out).toBe(`${body}\n${appended}`);
    expect(markedFenceOpenAtEnd(body)).toBe(f);
    expect(commonmarkFenceOpenAtEnd(body)).toBe(g);
    // Each reader on its own.
    expect(keepsAnchor(out, readers.commonmark!)).toBe(true);
    expect(keepsAnchor(out, readers.markdownIt!)).toBe(true);
    expect(keepsAnchor(out, readers.marked!)).toBe(true);
    // And the models agree with the readers about what is left open after it.
    expect(markedFenceOpenAtEnd(out)).toBe('');
    expect(commonmarkFenceOpenAtEnd(out)).toBe('');
    // Main's closer, for the record: the readers it left losing.
    expect(losers(`${body}\n${mainAppended}`)).toEqual(mainLost);
    // The reference copy writes the same, and a second run writes nothing.
    expect(reference.neutraliseBodyEnd(body, quiet)).toBe(out);
    expect(neutraliseBodyEnd(out, quiet)).toBe(out);
  });
});

describe('#9975 F and G against the real readers: the 1,884 closer sequences on the three bodies', () => {
  // The three bodies, and what main wrote for each (pinned, so the test needs no copy of main): as written and after main's output, six bases.
  const bodies = ['- a\n  ~~~\n````\n  `````~\n  `````  \n```', '```\n `````~\n- i\n  ```\n``\n```', '- a\n<x>y\n  ~~~\n````'];
  const mainOutputs = [`${bodies[0]}\n\`\`\``, `${bodies[1]}\n\`\`\`\`\`~\n\`\`\`\`\``, `${bodies[2]}\n~~~~`];
  const bases = bodies.flatMap((body, k) => [body, mainOutputs[k]!]);
  const runs = ['```', '````', '`````', '~~~', '~~~~', '~~~~~'];
  const lines = [...runs, ...runs.map((run) => `${run}x`)];
  const sequences: string[][] = [];
  for (const a of lines) {
    sequences.push([a]);
    for (const b of lines) {
      sequences.push([a, b]);
      for (const c of lines) sequences.push([a, b, c]);
    }
  }

  it('is 1,884 sequences per base', () => {
    expect(sequences).toHaveLength(1884);
    expect(bases).toHaveLength(6);
  });

  it('F is what marked holds open and G what CommonMark and markdown-it hold open, 0 exceptions; the closer of the #9679 rule saves the anchor wherever both are open', () => {
    let answered = 0;
    let both = 0;
    const wrong: string[] = [];
    const notSaved: string[] = [];
    for (const base of bases) {
      for (const sequence of sequences) {
        const text = `${base}\n${sequence.join('\n')}`;
        const f = markedFenceOpenAtEnd(text);
        const g = commonmarkFenceOpenAtEnd(text);
        if (f === null || g === null) continue;
        answered += 1;
        // A reader holds a fence open at the end where it loses the server's anchor that follows (every body here is bare fences and lines of two or three runs).
        if (keepsAnchor(text, readers.marked!) !== (f === '') || keepsAnchor(text, readers.commonmark!) !== (g === '') || keepsAnchor(text, readers.markdownIt!) !== (g === '')) wrong.push(text);
        if (f !== '' && g !== '') {
          both += 1;
          if (losers(`${text}\n${closersForBoth(f, g).join('\n')}`).length > 0) notSaved.push(text);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(notSaved).toEqual([]);
    // Every text is answered (no tab, carriage return, `|`, quote, `[` or `<`), and both families hold a fence open in 8,851 of the 11,304.
    expect(answered).toBe(11_304);
    expect(both).toBe(8_851);
  }, 120_000);
});

describe('#9975 the lines that end an item in marked (Victor\'s table): each rule has a body that is wrong without it', () => {
  // [rule, body, F]. marked itself is asserted below to lose the anchor exactly where F is not ''.
  it.each<[string, string, string]>([
    ['1. a blank line right after an empty marker line ends the item: the next fence is top-level', '-\n\n  ~~~', '~~~'],
    ['2. a shallow fence run ends the item', '- a\n  x\n````', '````'],
    ['2. a shallow fence run ends the item also while the item\'s own fence is open: it opens F (row 1 of #9683)', '- a\n  ~~~\n  x\n````', '````'],
    ['2. a shallow heading ends the item', '- a\n# h\n  ~~~', '~~~'],
    ['2. a shallow `<x>y` line ends the item (marked only: CommonMark reads it as a lazy line, and `  ~~~` is the item\'s)', '- a\n<x>y\n  ~~~', '~~~'],
    ['2. a shallow list marker ends the item', '- a\n1. b\n  ~~~', '~~~'],
    ['2. a shallow thematic break ends the item', '- a\n***\n  ~~~', '~~~'],
    ['3. a line indented to the content column goes on, also after a blank line: the fence is the item\'s', '- a\n\n  ~~~', ''],
    ['4. a lazy line after a blank line ends the item', '- a\n\nb\n  ~~~', '~~~'],
    ['4. a lazy line after a line indented four or more past the column ends the item (marked only)', '- a\n      x\nb\n  ~~~', '~~~'],
    ['4. a lazy line after a fence run ends the item', '- a\n  ~~~\nb\n  ~~~', '~~~'],
    ['4. a lazy line after a heading ends the item', '- a\n  # h\nb\n  ~~~', '~~~'],
    ['4. a lazy line after a thematic break ends the item', '- a\n  ***\nb\n  ~~~', '~~~'],
    ['4. marked cuts the column off the line before, also when that was a lazy line (marked only)', '- a\nxx```\nb\n  ~~~', '~~~'],
    ['5. any other lazy line goes on: the fence is the item\'s', '- a\nb\n  ~~~', ''],
  ])('%s', (_name, body, f) => {
    expect(markedFenceOpenAtEnd(body)).toBe(f);
    expect(keepsAnchor(body, readers.marked!)).toBe(f === '');
  });
});

describe('#9975 G: CommonMark ends an item\'s fence with the item, and reads a lazy line only in a paragraph', () => {
  it.each<[string, string, string]>([
    ['a fence in an item that the body ends in is no fence open at the end (the item ends there)', '- a\n  ```', ''],
    ['a top-level fence', 'x\n```', '```'],
    ['an item\'s fence ends where a line less indented than the item ends the item: the run after it is a top-level fence', '- a\n  ```\n````', '````'],
    ['`<x>y` is a lazy line of the item\'s paragraph, so `  ~~~` after it is the item\'s fence', '- a\n<x>y\n  ~~~', ''],
    ['a lazy line is not read after a blank line: it ends the item, and `  ~~~` is a top-level fence', '- a\n\nb\n  ~~~', '~~~'],
  ])('%s', (_name, body, g) => {
    expect(commonmarkFenceOpenAtEnd(body)).toBe(g);
    expect(keepsAnchor(body, readers.commonmark!)).toBe(g === '');
    expect(keepsAnchor(body, readers.markdownIt!)).toBe(g === '');
  });
});

describe('#9975 what the models give no answer for: the pass writes what main wrote', () => {
  // [name, body, F, G, main's output]. `null` is no answer.
  it.each<[string, string, string | null, string | null, string]>([
    ['a tab', '- a\n  ~~~\n\t````\n```', null, null, '- a\n  ~~~\n\t````\n```\n```'],
    // #10085 LOCAL P2-1: `- ` is an empty item to CommonMark and markdown-it and paragraph text to marked, so the closer for F would open a fence in marked.
    ['a marker and one space (LOCAL P2-1)', '* b\n---\n- \n  ```\n`````', null, null, '* b\n---\n- \n  ```\n`````'],
    ['a `|` line', '- a\n  ~~~\n| x |\n````', null, null, '- a\n  ~~~\n| x |\n````\n~~~~'],
    ['a quote', '- a\n  ~~~\n> q\n````', null, null, '- a\n  ~~~\n> q\n````\n~~~~'],
    ['a line that starts with `[`', '- a\n  ~~~\n[x]: y\n````', null, null, '- a\n  ~~~\n[x]: y\n````\n~~~~'],
    ['a `<` line that is no `<x>y` (a closing tag)', '- a\n</x>\n  ~~~', null, null, '- a\n</x>\n  ~~~'],
    ['a `<` line that is no `<x>y` (an HTML block)', '- a\n  ~~~\n<div>\n````', null, null, '- a\n  ~~~\n<div>\n````\n~~~~'],
    ['F: an underline below a paragraph of more than one line', 'p\nq\n===\n- a\n  ~~~\n````', null, '````', 'p\nq\n===\n- a\n  ~~~\n````\n~~~~'],
    ['F: a thematic break directly below a paragraph', 'p\n---x\n***\n- a\n  ~~~\n````', null, '````', 'p\n---x\n***\n- a\n  ~~~\n````\n~~~~'],
    ['G: an item inside an item', '- a\n  - b\n    ~~~\n````', '````', null, '- a\n  - b\n    ~~~\n````\n````'],
  ])('%s', (_name, body, f, g, main) => {
    expect(markedFenceOpenAtEnd(body)).toBe(f);
    expect(commonmarkFenceOpenAtEnd(body)).toBe(g);
    expect(neutraliseBodyEnd(body, quiet)).toBe(main);
    expect(reference.neutraliseBodyEnd(body, quiet)).toBe(main);
  });

  it('a tab after a closing run is no answer, also inside the fence it closes (marked reads it as text, CommonMark as a closer)', () => {
    expect(markedFenceOpenAtEnd('```\nx\n```\t')).toBeNull();
    expect(commonmarkFenceOpenAtEnd('```\nx\n```\t')).toBeNull();
  });

  it('a body with CRLF line ends, or bare CR line ends, is read as its LF twin (as the readers read it) and gets the closers with its own line end', () => {
    for (const body of ['- a\n  ~~~\n````\n  `````~\n  `````  \n```', '```\n `````~\n- i\n  ```\n``\n```', '- a\n<x>y\n  ~~~\n````']) {
      const twinOut = neutraliseBodyEnd(body, quiet);
      const crlf = body.replace(/\n/g, '\r\n');
      const cr = body.replace(/\n/g, '\r');
      for (const twin of [crlf, cr]) {
        expect(markedFenceOpenAtEnd(twin)).toBe(markedFenceOpenAtEnd(body));
        expect(commonmarkFenceOpenAtEnd(twin)).toBe(commonmarkFenceOpenAtEnd(body));
        expect(losers(twin)).toEqual(all);
        expect(losers(neutraliseBodyEnd(twin, quiet))).toEqual([]);
      }
      expect(neutraliseBodyEnd(crlf, quiet)).toBe(twinOut.replace(/\n/g, '\r\n'));
      // A body of bare CRs has no LF, so the closers follow it with LF: the twin read back (CR as LF) is the LF twin's output.
      expect(neutraliseBodyEnd(cr, quiet).replace(/\r/g, '\n')).toBe(twinOut);
    }
  });
});

describe('#9975 the models read a long line once (no split of it is tried again and again)', () => {
  const marks = 131_072;
  const msOf = (run: () => unknown): number => {
    const start = Date.now();
    run();
    return Date.now() - start;
  };
  // A `<x>` line, 131,072 characters of text, then a `<`: the tag pattern must fail in one pass (a pattern that backtracks over its text takes minutes).
  it.each([
    ['a tag line with text and a later `<`', `- a\n<x>${'a'.repeat(marks)}<\n  ~~~`],
    ['a marker line with a long content', `- ${'a'.repeat(marks)}\n  ~~~\n~~~~`],
    ['a spaced break that never ends', `${'- '.repeat(marks / 2)}x\n  ~~~`],
    ['a long run of hashes', `- a\n${'#'.repeat(marks)}\n  ~~~\n`],
    ['a backtick run, a backtick, more backticks', `${'`'.repeat(marks)}x\`\n  ~~~`],
  ])('%s: 131,072 characters take under two seconds', (_name, body) => {
    expect(msOf(() => markedFenceOpenAtEnd(body))).toBeLessThan(2000);
    expect(msOf(() => commonmarkFenceOpenAtEnd(body))).toBeLessThan(2000);
    expect(msOf(() => neutraliseBodyEnd(body, quiet))).toBeLessThan(2000);
  }, 60_000);
});

describe('#9975 the decision: both open, nothing open, only one open, and a second run', () => {
  it('both open, and the closer the passes before write closes both: that closer stays (main\'s output)', () => {
    const body = '- i\n  ```\n```';
    expect(markedFenceOpenAtEnd(body)).toBe('```');
    expect(commonmarkFenceOpenAtEnd(body)).toBe('```');
    expect(neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\``);
  });

  it('nothing open in either: the body is left as written', () => {
    const body = '- i\n  ```\n  c\n  ```\n';
    expect(markedFenceOpenAtEnd(body)).toBe('');
    expect(commonmarkFenceOpenAtEnd(body)).toBe('');
    expect(neutraliseBodyEnd(body, quiet)).toBe(body);
  });

  it('only G is open: as main writes it (#9682\'s pair)', () => {
    const body = '# h\n````  \n `````~\n- i\n  ```\n  ~~~';
    expect(markedFenceOpenAtEnd(body)).toBe('');
    expect(commonmarkFenceOpenAtEnd(body)).toBe('````');
    expect(neutraliseBodyEnd(body, quiet)).toBe(`${body}\n\`\`\`\`x\n\`\`\`\``);
  });

  it('the output of the rows is settled: the models find nothing open in it, and a second run writes nothing', () => {
    for (const body of ['- a\n  ~~~\n````\n  `````~\n  `````  \n```', '```\n `````~\n- i\n  ```\n``\n```', '- a\n<x>y\n  ~~~\n````']) {
      const out = neutraliseBodyEnd(body, quiet);
      expect(markedFenceOpenAtEnd(out)).toBe('');
      expect(commonmarkFenceOpenAtEnd(out)).toBe('');
      expect(neutraliseBodyEnd(out, quiet)).toBe(out);
    }
  });

  it('the same character: the longer run closes both; different characters: G, then Fx, then F', () => {
    expect(closersForBoth('`````', '```')).toEqual(['`````']);
    expect(closersForBoth('```', '`````')).toEqual(['`````']);
    expect(closersForBoth('~~~', '````')).toEqual(['````', '~~~x', '~~~']);
  });
});
