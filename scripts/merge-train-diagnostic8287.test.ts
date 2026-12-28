/**
 * #8287: the P3 follow-ups of the #8273 reviews of `safeDiagnostic` (scripts/merge-train-diagnostic.mjs). Synthetic sentinels only.
 * Each pin names the mutant it kills. Items 1 to 4 are the issue's own numbers; items 5 and 6 are those of its comment.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain .mjs module without declarations
import { INPUT_LIMIT, safeDiagnostic } from './merge-train-diagnostic.mjs';

describe('#8287 item 1: the input bound is the one the header costs out', () => {
  // Kills: the bound left at 4,000,000 units (U+FDFA, eighteen characters in NFKC: about 3 s and 1.8 GB at that size).
  it('is at most one million units', () => {
    expect(INPUT_LIMIT).toBeLessThanOrEqual(1_000_000);
  });
  // Kills: a bound above a million; a guard that prints a cut of the input.
  it('prints nothing of an input over a million units, with or without tail', () => {
    const over = `${'x'.repeat(1_000_001)} password=SYNTH87A`;
    const expected = `[not printed: the input is over ${INPUT_LIMIT} characters]`;
    expect(safeDiagnostic(over)).toBe(expected);
    expect(safeDiagnostic(over, { tail: true })).toBe(expected);
  });
  // Kills: an off-by-one that refuses the bound itself.
  it('still reads an input at the bound', () => {
    expect(safeDiagnostic(`${'x '.repeat(INPUT_LIMIT / 2 - 5)}the end   `, { tail: true })).toContain('the end');
  });
});

describe('#8287 item 2: an attached -p after a long run of options', () => {
  // Kills: the attached rule reading only the last 240 characters of the command for the client's name.
  it.each([240, 241, 500, 800])('redacts mycli -pSECRET after %i characters of options', (width) => {
    const out = safeDiagnostic(`mycli ${'-x '.repeat(Math.ceil(width / 3))}-pSYNTH87B db`);
    expect(out).not.toContain('SYNTH87B');
  });
  it('redacts it with the client behind a wrapper and a long run of options', () => {
    expect(safeDiagnostic(`docker exec db mysql ${'--column-statistics=0 '.repeat(20)}-pSYNTH87C`)).not.toContain('SYNTH87C');
  });
  // Kills: a rule that redacts every attached -p once the command is long (`gcc -pthread` in a long compile line).
  it('keeps -pthread of a long compile line, and a short attached -p of a command that is not the mysql family', () => {
    const long = `gcc ${'-Wall '.repeat(80)}-pthread -o out main.c`;
    expect(safeDiagnostic(long)).toBe(long.slice(0, 1000).trim());
    expect(safeDiagnostic('gcc -pthread -o out main.c')).toBe('gcc -pthread -o out main.c');
  });
  // Kills: the client's name taken from another command of the line (a break resets it).
  it('does not carry the client past a command break', () => {
    const line = `mycli --version; ${'-x '.repeat(100)}gcc -pthread`;
    expect(safeDiagnostic(line)).toContain('-pthread');
  });
  // Kills: a reset at the start of a LINE only (#8463): each break that ends a command in the middle of one has to reset it.
  it.each([';', ' &&', ' ||', ' |', ' &', '\n', ' `', ' (', ' )'])('does not carry the client past %j in the same line', (brk) => {
    expect(safeDiagnostic(`mycli --version${brk} gcc -pthread -o out main.c`)).toContain('-pthread');
  });
});

describe('#8287 item 3: client forms that were neither covered nor declared out', () => {
  // Kills: no AUTH rule for redis-cli.
  it.each([
    ['redis-cli AUTH SYNTH87D', 'SYNTH87D'],
    ['redis-cli -h cache AUTH SYNTH87E ping', 'SYNTH87E'],
    ['redis-cli auth user SYNTH87F', 'SYNTH87F'],
    ['docker exec r /usr/bin/redis-cli AUTH SYNTH87G', 'SYNTH87G'],
  ])('redacts the secret in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  it('keeps redis-cli without a password and prose about auth', () => {
    for (const text of ['redis-cli ping', 'redis-cli -h cache --scan', 'redis-cli authentication failed', 'auth is not set for redis-cli']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
  // A declared cost (the file header): the word `auth` after the client's name on a line is read as the command, whatever the line says.
  it('redacts what follows the word auth on a redis-cli line, prose included', () => {
    expect(safeDiagnostic('redis-cli: auth is not set')).toBe('redis-cli: auth [REDACTED]');
  });

  // Kills: the here-document body left in the text.
  it('redacts the body of a here-document fed to --password-stdin, and keeps what follows it', () => {
    const out = safeDiagnostic('docker login -u u --password-stdin <<EOF\nSYNTH87H\nEOF\necho done');
    expect(out).not.toContain('SYNTH87H');
    expect(out).toContain('echo done');
  });
  it.each([
    ['a quoted tag', "docker login --password-stdin <<'EOT'\nSYNTH87I\nEOT\nnext line"],
    ['a dashed, indented one', 'docker login --password-stdin <<-EOF\n\tSYNTH87J\n\tEOF\nnext line'],
    ['a body of several lines', 'docker login --password-stdin <<EOF\nSYNTH87K\nSYNTH87L\nEOF\nnext line'],
    ['a tag with the flag after it', 'docker login <<EOF --password-stdin\nSYNTH87M\nEOF\nnext line'],
  ])('redacts every line of the body of %s', (_name, input) => {
    const out = safeDiagnostic(input);
    expect(out).not.toMatch(/SYNTH87[I-M]/);
    expect(out).toContain('next line');
  });
  // Kills: a body that is cut at the first line when the terminator never comes.
  it('redacts a here-document body with no terminator to the end of the text', () => {
    expect(safeDiagnostic('docker login --password-stdin <<EOF\nSYNTH87N\nmore SYNTH87O')).not.toMatch(/SYNTH87[NO]/);
  });
  // Kills: a body redacted for a here-document of a command that is not a login.
  it('keeps the body of a here-document that is not fed to --password-stdin', () => {
    const text = 'cat <<EOF\nline one\nEOF\ndocker login --password-stdin';
    expect(safeDiagnostic(text)).toBe(text);
  });

  // Kills: a here-string redacted to the end of its first line only.
  it.each([
    ['double quotes', 'docker login --password-stdin <<< "first SYNTH87P\nsecond SYNTH87Q"\nnext line'],
    ['single quotes', "docker login --password-stdin <<< 'first SYNTH87P\nsecond SYNTH87Q'\nnext line"],
    ['an ANSI-C string', "docker login --password-stdin <<< $'first SYNTH87P\nsecond SYNTH87Q'\nnext line"],
    ['an escaped quote', 'docker login --password-stdin <<< "first \\" SYNTH87P\nsecond SYNTH87Q"\nnext line'],
  ])('redacts every line of a quoted here-string in %s', (_name, input) => {
    const out = safeDiagnostic(input);
    expect(out).not.toMatch(/SYNTH87[PQ]/);
    expect(out).toContain('next line');
  });
  it('redacts a quoted here-string that never closes to the end of the text', () => {
    expect(safeDiagnostic('docker login --password-stdin <<< "first SYNTH87R\nsecond SYNTH87S')).not.toMatch(/SYNTH87[RS]/);
  });
  it('keeps a here-string that is not fed to --password-stdin', () => {
    const text = 'cat <<< "a\nb"\nnext line';
    expect(safeDiagnostic(text)).toBe(text);
  });

  // Kills: either name missing from NESTED_PASSWORD_COMMANDS.
  it.each(['mongoimport', 'mongoexport'])('does not keep the -p exception of a command that runs %s', (client) => {
    expect(safeDiagnostic(`git x ${client} -u u -p SYNTH87T`)).not.toContain('SYNTH87T');
    expect(safeDiagnostic(`mkdir -p out && ${client} --uri x -p SYNTH87U`)).not.toContain('SYNTH87U');
  });

  // Kills: a Basic rule that reads the capital B only.
  it.each([
    ['basic c3ludGhldGljOlNZTlRIQkFTSUM=', 'c3ludGhldGljOlNZTlRIQkFTSUM'],
    ['sent basic dXNlcjptamFsbmZlaWNranQ back', 'dXNlcjptamFsbmZlaWNranQ'],
    ['sent BASIC dXNlcjptamFsbmZlaWNranQ back', 'dXNlcjptamFsbmZlaWNranQ'],
    ['sent basic dTpwdw== back', 'dTpwdw'],
    ['sent basic abcd1234 back', 'abcd1234'],
    ['sent basic AbcDefGhijklmnop back', 'AbcDefGhijklmnop'],
  ])('redacts the lower-case scheme in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
  // Kills: a lower-case rule without the guards of the capital one.
  it('keeps lower-case prose', () => {
    for (const text of ['basic installation failed', 'the basic usage notes', 'basic abcdefghijklmnopqrst', 'basic configuration', 'basic abcd123', 'basic block 12']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8287 item 4: .htpasswd in a path is not the client', () => {
  // Kills: `.htpasswd` read as the htpasswd client, so the end of the line was lost.
  it.each([
    'cat .htpasswd; tar -cbf out x',
    'cat /etc/apache2/.htpasswd; tar -cbf out x',
    'ls -la .htpasswd && tar -cbf out x',
    'cp .htpasswd.bak /tmp/x; tar -cbf out x',
    'cat htpasswd.bak; tar -cbf out x',
  ])('keeps the end of %s', (text) => {
    expect(safeDiagnostic(text)).toBe(text);
  });
  // Kills: the client no longer found at all after the fix.
  it.each([
    ['htpasswd -b .htpasswd bob SYNTH87V', 'SYNTH87V'],
    ['/usr/bin/htpasswd -b /etc/.htpasswd bob SYNTH87W', 'SYNTH87W'],
    ['sudo htpasswd -bc .htpasswd bob SYNTH87X', 'SYNTH87X'],
    ['Command failed: htpasswd -nb bob SYNTH87Y;tail', 'SYNTH87Y'],
  ])('still redacts the password in %s', (input, secret) => {
    expect(safeDiagnostic(input)).not.toContain(secret);
  });
});

describe('#8287 item 5: a short Basic value that holds a digit, + or /', () => {
  // Kills: the decoding rule taking letters only (and a bound of eight before the padding in the older rule).
  it.each(['ab:c', 'u:>>', 'x:??>', 'ab:c!', 'u:?', 'u:9+', 'uu:1', 'k:0', 'a:1'])('redacts Basic base64(%s)', (pair) => {
    const encoded = Buffer.from(pair).toString('base64');
    expect(safeDiagnostic(`sent Basic ${encoded} to the host`)).toBe('sent Basic [REDACTED] to the host');
    expect(safeDiagnostic(`sent Basic ${encoded.replace(/=+$/, '')} to the host`)).toBe('sent Basic [REDACTED] to the host');
  });
  // Kills: any short word with a digit after Basic redacted.
  it('keeps values that do not decode to user:password', () => {
    for (const text of ['Basic 12345', 'Basic 2024', 'Basic a1b2c3', 'Basic v1.2', 'Basic abc+', 'Basic 3/4', 'Basic step 1']) {
      expect(safeDiagnostic(text), text).toBe(text);
    }
  });
});

describe('#8287 item 6: the padded pin cases tell the decoding rule from the older ones', () => {
  // The cases of the padded pin in merge-train5976c.test.ts (`u:pw`, `u:p!`, `a:bc`; `a:b!` is this file's own): each must be unreachable by the older
  // rules, which want eight characters before the padding, or sixteen letters with three capitals; and `safeDiagnostic` must still redact it.
  it.each(['u:pw', 'u:p!', 'a:b!', 'a:bc'])('Basic base64(%s) is short and letters-only, and redacted', (pair) => {
    const encoded = Buffer.from(pair).toString('base64');
    expect(encoded.replace(/=+$/, '').length).toBeLessThan(8);
    expect(encoded).toMatch(/^[A-Za-z]+=+$/);
    expect(safeDiagnostic(`sent Basic ${encoded} to the host`)).toBe('sent Basic [REDACTED] to the host');
  });
});
