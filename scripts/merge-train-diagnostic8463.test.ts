/**
 * #8463: the P3 follow-ups of the #8454 seats of `safeDiagnostic` (scripts/merge-train-diagnostic.mjs). Synthetic sentinels only.
 * Each pin names the mutant it kills. Items are the issue's numbers. "Declared out" pins hold what the file header says is NOT redacted:
 * changing one is a decision, and needs this pin to change with it.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain .mjs module without declarations
import { DIAGNOSTIC_LIMIT, INPUT_LIMIT, safeDiagnostic } from './merge-train-diagnostic.mjs';

describe('#8463 item 1: a here-document tag with a backslash', () => {
  // Kills: the tag read only with or without quotes, so `<<\EOF` is no here-document and its body prints.
  it.each([
    ['<<\\EOF', 'docker login --password-stdin <<\\EOF\nSYNTH63A\nEOF\nnext line'],
    ['<<-\\EOF', 'docker login --password-stdin <<-\\EOF\n\tSYNTH63A\n\tEOF\nnext line'],
    ['<<\\EOF with the flag after it (two body lines: the flag rule alone takes one word past a newline)', 'docker login <<\\EOF --password-stdin\nSYNTH63A\nSYNTH63Q\nEOF\nnext line'],
  ])('redacts the body of %s and keeps what follows it', (_name, input) => {
    const out = safeDiagnostic(input);
    expect(out).not.toMatch(/SYNTH63[AQ]/);
    expect(out).toContain('next line');
  });
  // Kills: the backslash dropped from the tag but the closing line compared with it.
  it('ends the body at the line that is the tag, not the backslash', () => {
    const out = safeDiagnostic('docker login --password-stdin <<\\EOF\nSYNTH63A\nEOF\nSYNTH63B');
    expect(out).not.toContain('SYNTH63A');
    expect(out).toContain('SYNTH63B');
  });
});

describe('#8463 item 2: a locale-quoted here-string', () => {
  // Kills: a reader that accepts `$'` and not `$"`.
  it.each([
    ['$"..."', 'docker login --password-stdin <<< $"first SYNTH63C\nsecond SYNTH63D"\nnext line'],
    ['$"..." with an escaped quote', 'docker login --password-stdin <<< $"first \\" SYNTH63C\nsecond SYNTH63D"\nnext line'],
  ])('redacts every line of %s', (_name, input) => {
    const out = safeDiagnostic(input);
    expect(out).not.toMatch(/SYNTH63[CD]/);
    expect(out).toContain('next line');
  });
});

describe('#8463 item 3: mongostat, mongotop and mongofiles; redis-cli AUTH off its line', () => {
  // Kills: a client missing from NESTED_PASSWORD_COMMANDS. `ssh` keeps a `-p` of up to five digits, so a password of digits printed.
  it.each(['mongostat', 'mongotop', 'mongofiles'])('does not keep the -p exception of a command that runs %s', (client) => {
    expect(safeDiagnostic(`ssh db.example.test ${client} -p 12345`)).not.toContain('12345');
    expect(safeDiagnostic(`mkdir -p out && ${client} --host h -p SYNTH63E`)).not.toContain('SYNTH63E');
  });
  // Declared out (header): the secret is an argument of `echo` or `printf`, or on another line than the client's name.
  it.each([
    ['echo "AUTH SYNTH63F" | redis-cli', 'SYNTH63F'],
    ["printf 'AUTH SYNTH63G\\n' | redis-cli", 'SYNTH63G'],
    ['redis-cli\nAUTH SYNTH63H', 'SYNTH63H'],
  ])('declared out: %j prints its secret', (input, secret) => {
    expect(safeDiagnostic(input)).toContain(secret);
  });
});

describe('#8463 item 4: --password-stdin input the reader does not find (declared out)', () => {
  // The flag's line is redacted; a here-document that starts on the next line or is not the first on its line keeps its body.
  it('keeps the body of a here-document on the line after a continuation', () => {
    const out = safeDiagnostic('docker login --password-stdin \\\n<<EOF\nSYNTH63I\nEOF\nnext line');
    expect(out).toContain('SYNTH63I');
  });
  it('reads the first here-document of a line and not the second', () => {
    const out = safeDiagnostic('docker login --password-stdin <<A; cat <<B\nSYNTH63J\nA\nSYNTH63K\nB\nnext line');
    expect(out).not.toContain('SYNTH63J');
    expect(out).toContain('SYNTH63K');
  });
});

describe('#8463 item 5: an htpasswd client with a suffix', () => {
  // Kills: an exclusion of any `.word` after the name, which drops a real client (`htpasswd.exe`).
  it.each([
    ['htpasswd.exe -b f u SYNTH63L', 'SYNTH63L'],
    ['htpasswd.EXE -nb u SYNTH63M', 'SYNTH63M'],
    ['C:\\bin\\htpasswd.exe -b f u SYNTH63N', 'SYNTH63N'],
  ])('redacts the password in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: the narrowing taken too far: the backup files stay files.
  it.each(['cat htpasswd.bak; tar -cbf out x', 'cat htpasswd.old; tar -cbf out x', 'cat htpasswd.orig; tar -cbf out x'])(
    'keeps the end of %s',
    (text) => {
      expect(safeDiagnostic(text)).toBe(text);
    },
  );
  // Kills (#8630 item 4): the lookbehind dropped, which would read `.htpasswd` (a file) as the client. `.htpasswd.orig` stays in the list as the file shape, but it is kept
  // by the leading dot and by the suffix list alike, so it kills neither mutant alone: only a dotted name with no suffix, or one whose suffix is not on the list, tells them apart.
  it.each(['cat .htpasswd; tar -cbf out x', 'cat /etc/.htpasswd; tar -cbf out x', 'cat my.htpasswd; tar -cbf out x', 'cat my-htpasswd; tar -cbf out x', 'cat .htpasswd.txt; tar -cbf out x', 'cp .htpasswd.orig /tmp/x; tar -cbf out x'])(
    'keeps the end of %s (a name with something before htpasswd is a file)',
    (text) => {
      expect(safeDiagnostic(text)).toBe(text);
    },
  );
  // Kills (#8630, F5 of the BLIND seat): a lookbehind that also refuses `/`, which would take a client run by its path for a file and print its secret.
  it.each(['/usr/bin/htpasswd -b f u SYNTH8D', './htpasswd -b f u SYNTH8E', 'sudo /usr/bin/htpasswd -b /etc/x u SYNTH8F'])('redacts the password of %s (a client run by its path)', (input) => {
    expect(safeDiagnostic(input)).not.toMatch(/SYNTH8[DEF]/);
  });
  // Declared out (#8630 item 4): after the name, every suffix but the three backup ones makes the word a client, so a file `htpasswd.txt` costs the tail of its line.
  // Over-redaction, the safe side; changing it is a decision, and needs this pin to change with it.
  it.each(['htpasswd.txt', 'htpasswd.conf', 'htpasswd.php', 'htpasswd.exe'])('declared out: %s is read as the client and the tail of its line goes', (file) => {
    expect(safeDiagnostic(`cat ${file}; tar -cbf out x`)).toBe(`cat ${file}; tar -cbf [REDACTED]`);
  });
});

describe('#8463 item 6: the lower-case basic rules and a path (declared out)', () => {
  // The word is read in any case and `/` and `=` count as digit-like, so a path after `basic` is partly redacted, and the word comes out as `Basic`.
  it.each([
    ['basic auth/config', 'Basic [REDACTED]'],
    ['basic src/index.ts', 'Basic [REDACTED].ts'],
    ['the basic setup/guide failed', 'the Basic [REDACTED] failed'],
  ])('%j is printed as %j', (input, expected) => {
    expect(safeDiagnostic(input)).toBe(expected);
  });
  // Kills: the three rules drifting apart again (one of them left with a capital-only B). Each input is one that ONLY its rule redacts (#8630 item 1):
  // the long rule needs a digit, `+`, `/` or `=` in eight or more characters and a value that is not a pair (`foobar123456` has no colon, so the pair rule
  // leaves it); the capitals rule takes letters only, with three capitals; the pair rule takes a short value that decodes to `user:password`.
  it.each(['BASIC', 'Basic', 'basic', 'bAsIc'])('reads the word %s in each of the three rules', (word) => {
    expect(safeDiagnostic(`sent ${word} Zm9vYmFyMTIzNDU2 back`)).toBe('sent Basic [REDACTED] back'); // the long rule: a digit, not a pair
    expect(safeDiagnostic(`sent ${word} AbcDefGhijklmnopQrs back`)).toBe('sent Basic [REDACTED] back'); // the capitals rule: letters only
    expect(safeDiagnostic(`sent ${word} dTpwdw== back`)).toBe('sent Basic [REDACTED] back'); // the decoded-pair rule: short, decodes to `u:pw`
  });
});

describe('#8463 item 7: a command break stuck to a value (declared out)', () => {
  // The `;` is part of the value (a secret may hold one, #8057), so the next command is read as the mysql family's: over-redaction, the safe side.
  it('reads -pthread after `mysql -u a;` as the mysql family\'s', () => {
    expect(safeDiagnostic('mysql -u a; other -pthread')).toBe('mysql -u [REDACTED] other -p[REDACTED]');
  });
  // The same text with the break spaced off is two commands.
  it('keeps -pthread when the break stands alone', () => {
    expect(safeDiagnostic('mysql -u a ; other -pthread')).toBe('mysql -u [REDACTED] ; other -pthread');
  });
  // The header names `;` and `|` alike (#8630 item 8): a `|` stuck to the value is part of it (it goes with the value, so it is gone from the output: declared-out behaviour,
  // the safe side), and a spaced one is a break.
  it('reads -pthread after `mysql -u a|` as the mysql family\'s', () => {
    expect(safeDiagnostic('mysql -u a| other -pthread')).toBe('mysql -u [REDACTED] other -p[REDACTED]');
  });
  it('keeps -pthread when the pipe stands alone', () => {
    expect(safeDiagnostic('mysql -u a | other -pthread')).toBe('mysql -u [REDACTED] | other -pthread');
  });
});

describe('#8463 item 8: the attached -p reader costs the text, and only when it is needed', () => {
  // Counted, not timed (#8630 item 2): the reader reads every word of the command with one `RegExp.test`, so the number of `test` calls a run makes is a cost that
  // does not move with the runner's load, where a wall-clock bound can flake on a loaded one.
  // A plain counting wrapper, not `vi.spyOn`: a spy keeps the arguments of every call, and a quadratic run makes millions of them. It patches `RegExp.prototype` for the
  // length of one call and restores it in `finally`: these tests run one after the other, and must never be made concurrent (`it.concurrent`).
  const testCalls = (text: string): number => {
    const original = RegExp.prototype.test;
    let calls = 0;
    RegExp.prototype.test = function (this: RegExp, input: string): boolean {
      calls += 1;
      return original.call(this, input);
    };
    try {
      safeDiagnostic(text);
      return calls;
    } finally {
      RegExp.prototype.test = original;
    }
  };
  const shapes: ReadonlyArray<readonly [string, (n: number) => string]> = [
    ['many short words in one line', (n) => `mysql ${'a '.repeat(n)}-pSYNTH63O`],
    ['many short lines, each a command', (n) => `${'mysql -x\n'.repeat(n)}gcc -pthread`],
    ['many attached -p flags of other commands', (n) => 'gcc -pthread -pipe '.repeat(n)],
  ];
  // Kills: a per-word or per-line cost that is quadratic (the first-word table built once per flag, not once per text). Eight times the text must cost about eight times
  // the calls: a linear run is 8, a quadratic one 64, and a count that stopped growing is 1, so the ratio is held between 5 and 16 (#8630). Only `RegExp.test` is counted:
  // work done through `exec`, `match` or `replace` is not, so this pins the reader's own per-word work and is not a bound on every cost of the function.
  it.each(shapes)('%s: eight times the text, about eight times the calls', (_name, build) => {
    const small = testCalls(build(250));
    const large = testCalls(build(2_000));
    const ratio = large / small;
    expect(ratio).toBeGreaterThan(5);
    expect(ratio).toBeLessThan(16);
  });
  // Kills: the first-word table built eagerly. With no attached `-p` in the text no word is read against it; with one, every word is, so the run that has the flag
  // makes at least one more call per word than the same text without it.
  it('reads the words of a command only when an attached -p is there to judge', () => {
    const words = 1_000;
    const without = testCalls(`mysql ${'a '.repeat(words)}done`);
    const withFlag = testCalls(`mysql ${'a '.repeat(words)}-pSYNTH63O`);
    expect(withFlag - without).toBeGreaterThanOrEqual(words);
  });
  // Kills: the reader dropped with the laziness (the secret must still go, and a later flag after a keep is still judged).
  it('still redacts after a stretch of words, and keeps the compile flag', () => {
    expect(safeDiagnostic(`docker exec db mysql ${'a '.repeat(1000)}-pSYNTH63P`)).not.toContain('SYNTH63P');
    expect(safeDiagnostic('gcc -pthread -o out main.c')).toBe('gcc -pthread -o out main.c');
  });
});

describe('#8463 item 9: the input bound at its worst case', () => {
  // The bound is judged before NFKC, which makes U+FDFA eighteen characters; the header costs it at about 0.7 s and 0.5 GB.
  // Weighed (#8630 item 3): the allocation is the point of the test, so it stays at the worst case (about 0.7 s and 0.5 GB, as the header says), and it is the
  // only test of the file that allocates it. A smaller input would leave a quadratic rule on the expanded text untested.
  // Kills: a short-circuit that prints nothing for a huge input (an empty output is under any limit, so the bound alone would pass), a bound that lets the worst
  // input grow past what the header says, or a rule that is quadratic on the expanded text.
  it('one million U+FDFA completes, and prints exactly the diagnostic limit', () => {
    const out = safeDiagnostic('\uFDFA'.repeat(INPUT_LIMIT));
    expect(out.length).toBe(DIAGNOSTIC_LIMIT);
  }, 60_000);
  // The edge of the bound: one unit more is not read at all, and says why.
  it('one unit over the input limit prints the fixed line and none of the input', () => {
    const out = safeDiagnostic(`${'\uFDFA'.repeat(INPUT_LIMIT)}x`);
    expect(out).toBe(`[not printed: the input is over ${INPUT_LIMIT} characters]`);
  });
});

// #8630 item 7: a here-document tag that is not a bare word.
describe('a here-document tag with a dash or a dot (declared out)', () => {
  // The tag is read as the word before the dash or the dot, so the closing line (`END-1`, `EOF.`) never matches it and the body runs to the end of the text: everything after the
  // flag's line is redacted, `next line` included. Over-redaction, the safe side; a reader that took the whole tag would keep `next line`, and would change this pin.
  it.each([
    ['<<END-1', 'docker login --password-stdin <<END-1\nSYNTH8A\nEND-1\nnext line'],
    ['<<EOF.', 'docker login --password-stdin <<EOF.\nSYNTH8B\nEOF.\nnext line'],
  ])('redacts the rest of the text after %s', (_name, input) => {
    const out = safeDiagnostic(input);
    expect(out).not.toMatch(/SYNTH8[AB]/);
    expect(out).not.toContain('next line');
  });
  // The plain tag, beside it: the closing line ends the body and what follows is kept.
  it('ends the body of a plain tag at its closing line', () => {
    expect(safeDiagnostic('docker login --password-stdin <<EOF\nSYNTH8C\nEOF\nnext line')).toBe('docker login --password-stdin [REDACTED]\n[REDACTED]\nEOF\nnext line');
  });
});
