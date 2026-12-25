/**
 * #8463: the P3 follow-ups of the #8454 seats of `safeDiagnostic` (scripts/merge-train-diagnostic.mjs). Synthetic sentinels only.
 * Each pin names the mutant it kills. Items are the issue's numbers. "Declared out" pins hold what the file header says is NOT redacted:
 * changing one is a decision, and needs this pin to change with it.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain .mjs module without declarations
import { INPUT_LIMIT, safeDiagnostic } from './merge-train-diagnostic.mjs';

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
  it.each(['cat htpasswd.bak; tar -cbf out x', 'cat htpasswd.old; tar -cbf out x', 'cat htpasswd.orig; tar -cbf out x', 'cp .htpasswd.orig /tmp/x; tar -cbf out x'])(
    'keeps the end of %s',
    (text) => {
      expect(safeDiagnostic(text)).toBe(text);
    },
  );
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
  // Kills: the three rules drifting apart again (one of them left with a capital-only B).
  it.each(['BASIC', 'Basic', 'basic', 'bAsIc'])('reads the word %s in each of the three rules', (word) => {
    expect(safeDiagnostic(`sent ${word} dXNlcjptamFsbmZlaWNranQ back`)).toBe('sent Basic [REDACTED] back'); // the long rule
    expect(safeDiagnostic(`sent ${word} AbcDefGhijklmnopQrs back`)).toBe('sent Basic [REDACTED] back'); // the capitals rule
    expect(safeDiagnostic(`sent ${word} dTpwdw== back`)).toBe('sent Basic [REDACTED] back'); // the decoded-pair rule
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
});

describe('#8463 item 8: the attached -p reader costs the text, and only when it is needed', () => {
  const timed = (text: string): number => {
    const start = performance.now();
    safeDiagnostic(text);
    return performance.now() - start;
  };
  // Kills: a per-word or per-line cost that is quadratic. A generous bound on a linear run (a few hundred ms), with a gap of orders to a quadratic one.
  it('many short words in one line', () => {
    expect(timed(`mysql ${'a '.repeat(200_000)}-pSYNTH63O`)).toBeLessThan(5000);
  });
  it('many short lines, each a command', () => {
    expect(timed(`${'mysql -x\n'.repeat(80_000)}gcc -pthread`)).toBeLessThan(5000);
  });
  it('many attached -p flags of other commands', () => {
    expect(timed('gcc -pthread -pipe '.repeat(40_000))).toBeLessThan(5000);
  });
  // Kills: the reader dropped with the laziness (the secret must still go, and a later flag after a keep is still judged).
  it('still redacts after a stretch of words, and keeps the compile flag', () => {
    expect(safeDiagnostic(`docker exec db mysql ${'a '.repeat(1000)}-pSYNTH63P`)).not.toContain('SYNTH63P');
    expect(safeDiagnostic('gcc -pthread -o out main.c')).toBe('gcc -pthread -o out main.c');
  });
});

describe('#8463 item 9: the input bound at its worst case', () => {
  // The bound is judged before NFKC, which makes U+FDFA eighteen characters; the header costs it at about 0.7 s and 0.5 GB.
  // Kills: a bound that lets the worst input grow past what the header says, or a rule that is quadratic on the expanded text.
  it('one million U+FDFA completes, and prints at most the diagnostic limit', () => {
    const out = safeDiagnostic('\uFDFA'.repeat(INPUT_LIMIT));
    expect(out.length).toBeLessThanOrEqual(1000);
  }, 60_000);
});
