/**
 * #5976 slice C: what the train prints of a failed command. Used by `push` (git and gh diagnostics) and `test` (the preparation
 * steps), so one definition decides what may leave the host in a message, a result file or a PR comment.
 *
 * THE LIST OF FORMS IS CLOSED. A credential in a shape this file does not name is NOT redacted; the only limit that holds for
 * any text is the bound. Every shape found in a review is pinned in scripts/merge-train5976c.test.ts: add the next one there.
 *
 * WHEN A SECRET KEPT AND A MESSAGE LOST CONFLICT, THE MESSAGE LOSES (#8057). A value is redacted to its end, so a secret that holds a
 * delimiter loses its whole value and a following word in the same token goes with it; a name is redacted by what it says, so
 * `my_auth=ok` goes too. What a rule keeps is named below (`KEEPS_DASH_P`, `KEEPS_DASH_U`, `keepsShortFlag`, `keepsValue`) and each is pinned: it is a short closed list of
 * the forms whose meaning is certain (`mkdir -p`, `docker run -p 8080:80`, `git push -u`, `pwd: /home/x`, `pass: 12`), never a shape
 * that merely looks harmless.
 *
 * WHAT IS LEFT OUT, AND WHY (#8173). Each is a decision; changing one needs a pin.
 * - `my-key: S`, `primary_key`, `sort_key` and every other `_key` name: only `key`, `api_key`, `private_key`, `secret_key`, `access_key`,
 *   `ssh_key`, `deploy_key`, `signing_key`, `encryption_key` and `master_key` are read. A rule for any `_key` would take database keys, the
 *   commonest `_key` words in this repository's test output. A secret under another `_key` name is printed.
 * - `pass: 12` to `pass: 123` (and `pass=3`): kept. It is how a test count is written, so a PIN of up to three digits after `pass` is printed.
 * - `-u` outside the closed lists (`ps -u root`, `tar -u`) and a wrapper form not on the list (`xargs mkdir -p {}`, `nice -n 5 mkdir -p x`)
 *   are redacted: the safe side, at the cost of a word of the message.
 * - A command nested in another with no break or quote keeps the outer command's exception unless it is one of
 *   `NESTED_PASSWORD_COMMANDS`, a closed list.
 * - A secret piped into `--password-stdin` (`echo S | docker login --password-stdin`) is an argument of `echo`, which no rule names; so is one piped
 *   into `redis-cli` (`echo "AUTH S" | redis-cli`, `printf 'AUTH S\n' | redis-cli`). An `AUTH` on a LATER line than `redis-cli` is not read either: the rule
 *   reads one line (#8463). These are declared limits and a product decision, not gaps waiting for a fix (#8630): `echo "AUTH S" | redis-cli` and an `AUTH` on a later
 *   line are a plausible real-world shape, and closing one is a new issue with its own pin, not an edit of this note.
 * - The here-document or here-string of `--password-stdin` is read when it starts on the flag's own line and is the first on it. A `<<EOF` on the next
 *   line after a `\` continuation, and a second here-document on the same line (`<<A; cat <<B`), keep their bodies (#8463).
 * - `mongostat`, `mongotop` and `mongofiles` are on `NESTED_PASSWORD_COMMANDS` (#8463): the `-p` exception of a command that runs one (`ssh db mongostat -p
 *   12345`) does not apply.
 * - The lower-case `basic` rules read `/` and `=` as digit-like: `basic auth/config` and `basic src/index.ts` are partly redacted, and the word is
 *   printed as `Basic`. The cost of reading the word in any case (#8287, #8463).
 * - A `;` or `|` stuck to the end of a flag's value is part of the value (`mysql -u a; other -pthread`): the command break is lost and `-pthread`
 *   is read as the mysql family's. The safe side; a secret may hold either character (#8057, #8463).
 * - A `Basic` value (any case of the word) that is neither long enough for the shapes the rules below name nor decodes to printable ASCII
 *   `user:password` is printed: a short word with a digit, `+` or `/` that is not base64 of a pair is prose.
 * - After `redis-cli` on a line, the word `auth` in any case and everything after it is redacted, prose (`redis-cli: auth is not set`) included (#8287).
 * - A client's name more than 240 characters before a spaced `-p` or `-u` is not known, and that flag is redacted; an attached `-pX` reads the whole
 *   command before it for a mysql-family name (#8287).
 * - Cost: a long run of short flags costs a few microseconds per character, many times a line without them. It is linear, so it is not cached.
 *   The longest input costs about 0.7 s and 0.5 GB (one million U+FDFA, eighteen characters each in NFKC; four million took 3 s and 1.8 GB, #8287); the one test that runs it, at that size on purpose, is item 9 of
 *   scripts/merge-train-diagnostic8463.test.ts, and it holds the allocation for about a second (#8630). An
 *   input over the bound prints nothing of itself, `tail: true` included: a build log over a million units says why it failed in no message.
 *   Why `tail: true` does not cut first: the failure reason of a long log is at its end, but a cut made before redaction can part a secret from the
 *   name or the `BEGIN` line that marks it, and the printer cannot know where a safe cut is. A caller that wants the reason of a log over the bound
 *   cuts it itself, at a line boundary, and passes the tail (#8463).
 */

/** The longest diagnostic printed, in characters. */
export const DIAGNOSTIC_LIMIT = 1000;
/**
 * The longest input read, in UTF-16 units, judged before NFKC, which can make one character eighteen (#8173). A longer input is not printed at
 * all: a cut before redaction could part a secret from the name or the `BEGIN` line that identifies it.
 */
export const INPUT_LIMIT = 1_000_000;

/** Terminal control sequences: CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL` or `ESC \`) and two-character escapes. */
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** Control characters except tab and newline (C0, DEL and C1), and the invisible ones: zero-width and bidi marks, line and paragraph separators. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu;

/** A token shape's prefix may follow `_` or `-` (`NPM_ghp_...`), but not a letter or digit (`pnpm_` is not `npm_`). */
const AFTER = '(?<![A-Za-z0-9])';
const TOKENS = new RegExp(`${AFTER}(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|hdr_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|npm_[A-Za-z0-9]+|glpat-[A-Za-z0-9_-]+|xox[abposr]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16}|dckr_pat_[A-Za-z0-9_-]+|[sr]k_(?:live|test)_[A-Za-z0-9]+|whsec_[A-Za-z0-9]{16,}|ASIA[0-9A-Z]{16}|xapp-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{32,}|do[opr]_v1_[A-Za-z0-9]{16,}|SK[0-9a-f]{32}(?![A-Za-z0-9])|glsa_[A-Za-z0-9_]{16,}|lin_api_[A-Za-z0-9]{16,}|shp[a-z]{2}_[A-Za-z0-9]+|sq0[a-z]{3}-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]{20,}|SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}|ya29\\.[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*)`, 'g');
/**
 * A name that holds a secret: any identifier that CONTAINS one of these words, whatever sits before or after it (`PGPASSWORD`,
 * `accessToken`, `secretKey`, `aws_secret_access_key`, `NPM_TOKEN`, `token_value`).
 */
const SECRET_WORD = '(?:password|passwd|passphrase|token|secret|api[_-]?key|private[_-]?key|access[_-]?key|(?:ssh|deploy|signing|encryption|master)[_-]?key(?!gen|scan)|credential)';
/**
 * What a value may be: a quoted string (with spaces and escaped quotes, or unterminated to the end of the line) or one bare word.
 * A backslash takes the next character with it, so `"a\"b c"` is one value.
 */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const VALUE = `(?:${QUOTED}|["'][^\\n]*|\\S+)`;
/** A flag's value: the same. A bare word runs to whitespace, not to the first `,` `&` `<` `>` or `}` (#8057): a secret may hold any of them. */
const FLAG_VALUE = VALUE;
/**
 * Whether a name (one identifier run, taken whole) is a secret's: it contains a secret word anywhere (`SECRET_WORD`), or it ENDS in one of
 * the short words below at its start or after a separator (`db_pass`, `--pass`, `-pass`, `_auth`, `my_auth`, `X-Auth`, `SENTRY_DSN`;
 * not `passed`, `bypass`, `compass`, `cwd`, `author`, `oauth` or `--pass-through`), or it is `key` alone (`primary_key`, `keyboard` are not).
 */
const SECRET_WORD_TEST = new RegExp(SECRET_WORD, 'i');
const SHORT_NAME_TEST = /(?:^|[_-])(?:pass|pwd|auth|creds?|dsn|sessionid|session[_-]id)$|^key$/i;
/** The dashes of a flag (`--key`) are not part of its name. */
const isSecretName = (name) => {
  const bare = name.replace(/^-+/, '');
  return SECRET_WORD_TEST.test(bare) || SHORT_NAME_TEST.test(bare);
};
/** A flag-shaped word: `--x`, `-x` or `--x=y`. A secret flag does not take one as its value (`--token --password X` is two flags). */
const FLAG_SHAPED = /^--?[A-Za-z][A-Za-z0-9_-]*(?:=|$)/;
/** Directories a working-directory line names (`pwd: /home/x/work`); a path under none of them is a value. */
const WORKING_DIRECTORY = /^\/(?:home|Users|root|tmp|var|usr|opt|srv|mnt|app|work|workspaces?|builds?|data|github|runner|code|src|repo)(?:\/[A-Za-z0-9._-]+)*\/?$/;
/**
 * Values a short name keeps: `pass: 12` (a count of one to three digits) and `pwd: /home/x/work` (a working directory under a
 * well-known root), for those two exact names only. `password=12`, `db_pass=12` and `mysql_pwd=/home/x` are redacted.
 */
function keepsValue(name, value) {
  const lower = name.toLowerCase();
  if (lower === 'pass' && /^\d{1,3}$/.test(value)) return true;
  return lower === 'pwd' && WORKING_DIRECTORY.test(value);
}
/** A flag, and a name before `=` or `:` (a JSON key, `env[name]=`); each takes its identifier run whole, and a lookbehind keeps a match from starting inside a run. */
const FLAG_HEAD = '(?<![A-Za-z0-9_-])(--?[A-Za-z0-9_-]+)\\s+';
const NAME_HEAD = '["\']?(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)["\']?\\]?\\s*[=:]\\s*';

/**
 * Redact the value after each secret name or flag. The name is tested in a function on the whole identifier run, so a long run of
 * separators or secret words costs its length once, where a pattern that looked for the word inside the run rescanned it from every
 * word (quadratic, on a tool's whole output). A name that is not a secret's does not consume its value, so a secret inside is found.
 */
function redactByName(text, head, value, { flags = false, keeps } = {}) {
  const find = new RegExp(head, 'g');
  const take = new RegExp(value, 'y');
  let out = '';
  let last = 0;
  let match;
  while ((match = find.exec(text))) {
    const end = match.index + match[0].length;
    find.lastIndex = end;
    if (!isSecretName(match[1])) continue;
    take.lastIndex = end;
    const found = take.exec(text);
    if (!found) continue;
    // `--token --password X`: the next flag is not this one's value; the scan goes on from it, so its own value is found.
    if (flags && FLAG_SHAPED.test(found[0])) continue;
    if (keeps?.(match[1], found[0])) continue;
    out += `${text.slice(last, end)}[REDACTED]`;
    last = end + found[0].length;
    find.lastIndex = last;
  }
  return out + text.slice(last);
}

/** Where a command may start: after `;`, `|`, `||`, `&&` or a newline. */
/** A command ends at `;`, `|`, `||`, `&`, `&&` or a newline, and a command substitution, a subshell or the end of a group starts a new one (`$(curl -u ...)`, `` `curl -u ...` ``, `(mkdir -p x)`, `(git status) docker login`). */
const COMMAND_BREAK = /[;|&\n`()]/g;
const DOCKERS = new Set(['docker', 'podman', 'nerdctl']);
/** Words that run the next command: `sudo mkdir -p x` is `mkdir`. A closed list. */
const WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'exec', 'command', 'nice']);
/** A colour code, the one escape that cannot move a line. */
const COLOUR = /\x1b\[[0-9;:]*m/g;
/**
 * What, once the colour codes are gone, means the strips below remove something that may separate two lines: any escape, any control character
 * but tab and newline, and the line and paragraph separators. Not a list of joiners, which was always short of one (#8173); an invisible format
 * character (`\p{Cf}`) is not one.
 */
const LINE_JOINERS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Zl}\p{Zp}]/u;
/** Commands that take a password, and `login`: after one of these words no `-p` or `-u` exception applies, whatever command runs it (#8173). */
const NESTED_PASSWORD_COMMANDS = new Set(['sshpass', 'curl', 'mongo', 'mongosh', 'mongodump', 'mongorestore', 'mongoimport', 'mongoexport', 'mongostat', 'mongotop', 'mongofiles', 'redis-cli', 'htpasswd', 'login']);
/** The options of a wrapper that take no value, the only ones read past before the command: `sudo -E mkdir -p x`, `env -i git push -u`. */
const WRAPPER_FLAGS = new Set(['-E', '-i', '-n', '-H', '-S', '-b', '-k', '-P', '-v']);
/** Commands whose `-p` is `--parents`, `--preserve` or `--partial`, and whose `-u` is `--unique`, `--update` or an upstream. A closed list: add one here with its pin. */
const KEEPS_DASH_P = new Set(['mkdir', 'cp', 'install', 'rsync', 'ls']);
const KEEPS_DASH_U = new Set(['sort', 'uniq', 'ls']);
const MYSQL_FAMILY = /^(?:mysql[\w-]*|mariadb[\w-]*|mycli)$/i;
/** A published port: `8080:80`, `127.0.0.1:8080:80`, `5000-5010:5000-5010/udp`. */
const PORT_MAPPING = /^(?:[\d.]+:)?\d+(?:-\d+)?:\d+(?:-\d+)?(?:\/(?:tcp|udp|sctp))?$/;
const commandWord = (word) => word.replace(/^["']+/, '').replace(/^.*\//, '');

/**
 * The command a segment runs and its subcommand, from the words of the segment before the flag: the first word that is not an
 * option, a prompt or trace mark (`+`, `$`), an assignment (`CI=1`) or a wrapper (`sudo`), after the last `: ` (`Command failed: mkdir -p x`
 * runs `mkdir`; a lead-in of any other shape makes the command unknown, and its flag is redacted). The command is the segment's own: text before a `;`, `|`, `&&`, newline,
 * backtick, `(` or `)` belongs to another command, and a word later in the segment is an argument, not the command.
 */
function commandOf(segment, lead = scanQuotes(segment).lead) {
  const words = (lead < 0 ? segment : segment.slice(lead + 2)).split(/\s+/).filter(Boolean);
  let command = '';
  for (let i = 0; i < words.length; i += 1) {
    const word = commandWord(words[i]);
    // An option before the command is skipped only if it takes no value (`sudo -E`, `env -i`); any other (`sudo -g git curl ...`) may hold a
    // value that looks like a command, so the command is unknown and its flag is redacted.
    // `command -v git` looks a name up and runs nothing.
    const lookup = (word === '-v' || word === '-V') && commandWord(words[i - 1] ?? '') === 'command';
    if (!command && word.startsWith('-') && (lookup || !WRAPPER_FLAGS.has(word))) return { command: '', subcommand: '', subsubcommand: '' };
    if (word.startsWith('-') || /^[+$#>]+$/.test(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || WRAPPERS.has(word)) continue;
    if (!command) { command = word; continue; }
    return { command, subcommand: word, subsubcommand: commandWord(words.slice(i + 1).find((w) => !w.startsWith('-')) ?? '') };
  }
  return { command, subcommand: '', subsubcommand: '' };
}

/**
 * Reads a segment the way a shell reads quotes: `'...'` holds anything, `"..."` and the bare text take a backslash as an escape, and a quote of the
 * other kind inside one is plain text. `open` is a quote left open at its end (the flag is inside a quoted value: `git -c core.sshCommand='sshpass -p S
 * ssh' fetch`), and `lead` is the last `: ` outside every quote (`Command failed: mkdir -p x`), not one inside (`curl -d 'kind: git push' -u a:S`).
 */
function scanQuotes(segment) {
  let state = '';
  let lead = -1;
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (c === '\\' && state !== "'") { i += 1; continue; }
    if (state) { if (c === state) state = ''; continue; }
    if (c === '"' || c === "'") state = c;
    else if (c === ':' && segment[i + 1] === ' ') lead = i;
  }
  return { open: state !== '', lead };
}

/**
 * Whether `-p` or `-u` is a known non-secret here, judged by the command it belongs to and nothing else in the line: `mkdir -p`,
 * `cp -p`, `install -p`, `rsync -p`, `ls -p`; `git ... -p` and `git ... -u` (an upstream); `docker run -p 8080:80` (and create, podman,
 * nerdctl: a published port, nothing else); `ssh -p 2222`; `sort -u`; a bare `mysql -p` before another flag. `docker login -u u -p
 * secret`, `sshpass -p secret`, `curl -u a:b` inside `git clone "$(...)"` and `-p 12345678` after any other command are not in it.
 * Anything not named here is redacted.
 */
function keepsShortFlag(flag, value, segment) {
  const { open, lead } = scanQuotes(segment);
  if (open) return false;
  if (segment.split(/\s+/).some((word) => NESTED_PASSWORD_COMMANDS.has(commandWord(word).replace(/:$/, '')))) return false;
  const { command: first } = commandOf(segment, lead);
  // The command's own flag is the first of its kind. A second one in the same segment belongs to something nested in its arguments
  // (`mkdir -p x docker login -p S`); only a container's repeated `-p` (several ports) is read again, and it needs a port mapping.
  if (!DOCKERS.has(first) && new RegExp(`(^|\\s)${flag}(\\s|$)`).test(segment)) return false;
  const { command, subcommand, subsubcommand } = commandOf(segment, lead);
  if (command === 'git') return true;
  if (flag === '-u') return KEEPS_DASH_U.has(command);
  if (KEEPS_DASH_P.has(command)) return true;
  if (DOCKERS.has(command)) {
    const verb = subcommand === 'container' ? subsubcommand : subcommand;
    return (verb === 'run' || verb === 'create') && PORT_MAPPING.test(value);
  }
  if (command === 'ssh') return /^\d{1,5}$/.test(value);
  return MYSQL_FAMILY.test(command) && value.startsWith('-');
}

/**
 * `-u user:pass` (curl), `-p secret` (docker login, sshpass, mongo) and, for the mysql family only, the attached `-psecret` or `-p'a b'`.
 * What the command is comes from the text before the flag in the same command (see `COMMAND_BREAK`), at most 240 characters of it, so the
 * cost is the text's length; a command whose name is further back than that is not known, and its flag is redacted.
 */
function redactShortFlags(text, { keeps = true } = {}) {
  const context = (source) => {
    const starts = [0];
    for (const m of source.matchAll(COMMAND_BREAK)) starts.push(m.index + m[0].length);
    return (index) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= index) lo = mid; else hi = mid - 1;
      }
      // `cut`: the window starts inside the command, so its first word and its quotes cannot be trusted.
      return { segment: source.slice(Math.max(starts[lo], index - 240), index), cut: index - 240 > starts[lo] };
    };
  };
  const before = context(text);
  // A following `-p` or `-u` is not the value: in `ls -p -p S` it is read on its own, as the second of its kind.
  text = text.replace(new RegExp(`(^|\\s)(-[up])(\\s+)(?!-[up](?:\\s|$))(${FLAG_VALUE})`, 'g'), (match, pre, flag, gap, value, offset) => {
    const { segment, cut } = before(offset + pre.length);
    if (keeps && !cut && keepsShortFlag(flag, value, segment)) return match;
    return `${pre}${flag}${gap}[REDACTED]`;
  });
  // The attached form is read against the whole command before it, not the last 240 characters: `mycli <long options> -pSECRET` (#8287). The first
  // mysql-family word of each command is found once, so the cost stays the text's length; and only when an attached `-pX` is there to judge (#8463).
  let hasMysqlWordBefore;
  return text.replace(new RegExp(`(^|\\s)-p(?=\\S)(?!-)(${FLAG_VALUE})`, 'g'), (match, pre, value, offset) => {
    hasMysqlWordBefore ??= mysqlWordBefore(text);
    // Any word of the command: `docker exec db mysql -pSECRET` runs mysql, and redacting more is the safe side here.
    return hasMysqlWordBefore(offset + pre.length) ? `${pre}-p[REDACTED]` : match;
  });
}

/**
 * For each command of the text (see `COMMAND_BREAK`), where its first mysql-family word starts; returns a predicate: whether one starts before an index
 * in the same command. A word is read whole, so the flag's own word is never one.
 */
function mysqlWordBefore(text) {
  const starts = [0];
  for (const m of text.matchAll(COMMAND_BREAK)) starts.push(m.index + m[0].length);
  const first = new Array(starts.length).fill(Infinity);
  const segmentOf = (index) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  for (const word of text.matchAll(/\S+/g)) {
    if (!MYSQL_FAMILY.test(commandWord(word[0]))) continue;
    const segment = segmentOf(word.index);
    first[segment] = Math.min(first[segment], word.index);
  }
  return (index) => first[segmentOf(index)] < index;
}

/**
 * The secret forms of clients the flag rules above do not name (#8173), one line at a time: after the client's name anywhere earlier in the line,
 * so the cost is the line's length and a wrapper (`docker exec`) does not hide it.
 */
function redactClientSecrets(line) {
  const after = (client, rewrite) => {
    const at = line.search(client);
    if (at >= 0) line = line.slice(0, at) + rewrite(line.slice(at));
  };
  const flagValue = (flag, skipsFlag) => (rest) =>
    rest.replace(new RegExp(`(\\s)(${flag}\\s+)(${FLAG_VALUE})`, 'g'), (match, pre, head, value) =>
      skipsFlag && FLAG_SHAPED.test(value) ? match : `${pre}${head}[REDACTED]`);
  after(/(?<![\w-])redis-cli(?![\w-])/, flagValue('-a', false));
  // `redis-cli AUTH [user] password`: the command's own arguments, to the end of the line (#8287).
  after(/(?<![\w-])redis-cli(?![\w-])/, (rest) => rest.replace(/(\sAUTH\s+)\S.*$/i, '$1[REDACTED]'));
  // psql's `-W` asks for a prompt and takes no value; a word typed after it is taken for the password it was meant to be.
  after(/(?<![\w-])(?:psql|pg_dump|pg_dumpall|pg_restore)(?![\w-])/, flagValue('-W', true));
  // htpasswd's batch mode takes the password as its last argument: everything after the flag goes, the file and user with it.
  // `.htpasswd` in a path is a file, not the client (#8287): no `.` before the name, and none of the backup suffixes after it (`htpasswd.bak`,
  // `.old`, `.orig`). Any other suffix is a client with one (`htpasswd.exe -b f u S`, #8463).
  after(/(?<![\w.-])htpasswd(?![\w-]|\.(?:bak|old|orig)(?![\w-]))/, (rest) => rest.replace(/(\s-(?=[A-Za-z0-9]*b)[A-Za-z0-9]+)\s+\S.*$/, '$1 [REDACTED]'));
  // A here-string is the password of `--password-stdin`, to the end of the line.
  if (line.includes('--password-stdin')) line = line.replace(/<<<.*$/, '<<<[REDACTED]');
  return line;
}

/**
 * The input of `--password-stdin` that stands on the lines after it (#8287): the body of a here-document (`<<EOF`, `<<-EOF`, `<<'EOF'`) to the line that is
 * its tag, or to the end of the text; and the rest of a quoted here-string (`<<< "a` ... `b"`, `'...'`, `$'...'`) to the line that closes it, or to the end.
 * The line that holds the flag is left for `redactClientSecrets`, which takes its own here-string. Text after a closing quote on its line goes with it:
 * the safe side. A text with no `--password-stdin` is returned as it is.
 */
function redactStdinBodies(text) {
  if (!text.includes('--password-stdin')) return text;
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    out.push(lines[i]);
    if (!lines[i].includes('--password-stdin')) continue;
    // The tag may be quoted (`'EOF'`, `"EOF"`) or have a backslash before it (`<<\EOF`): each stops the shell expanding the body, not reading it (#8463).
    const doc = /(?<!<)<<(?!<)-?[ \t]*(?:(["'])([A-Za-z_][A-Za-z0-9_]*)\1|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(lines[i]);
    if (doc) {
      const tag = doc[2] ?? doc[3];
      let end = i + 1;
      while (end < lines.length && lines[end].trim() !== tag) end += 1;
      if (end > i + 1) out.push('[REDACTED]');
      i = end - 1;
      continue;
    }
    // `$'...'` (ANSI-C) and `$"..."` (locale) are read like the quote they carry (#8463).
    const str = /<<<[ \t]*(?:\$(?=['"])|(?=["']))(["'])/.exec(lines[i]);
    if (!str) continue;
    // Read the quote the way the shell does: a backslash takes the next character in `"..."` and `$'...'`, not in `'...'`.
    const escapes = str[1] === '"' || lines[i][str.index + str[0].length - 2] === '$';
    let end = i;
    let at = str.index + str[0].length;
    let closed = false;
    for (; end < lines.length && !closed; end += 1, at = 0) {
      for (; at < lines[end].length; at += 1) {
        if (escapes && lines[end][at] === '\\') at += 1;
        else if (lines[end][at] === str[1]) { closed = true; break; }
      }
      if (closed) break;
    }
    if (end > i) {
      out.push('[REDACTED]');
      i = Math.min(end, lines.length - 1);
    }
  }
  return out.join('\n');
}

/** The word `Basic` in any case, whole, and the space after it: the front of the three bare-`Basic` rules in `safeDiagnostic` (one copy, #8463). */
const BASIC = String.raw`\b[Bb][Aa][Ss][Ii][Cc]\s+`;
/**
 * The three bare-`Basic` rules, compiled once (#8630): they were built again on every call. A global pattern given to `replace` starts at index 0 each time, and none
 * of the three callbacks reads the text again, so sharing them keeps no state from one call to the next.
 */
const BASIC_LONG = new RegExp(String.raw`${BASIC}(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}`, 'g');
const BASIC_CAPITALS = new RegExp(String.raw`${BASIC}(?=(?:[a-z]*[A-Z]){3})[A-Za-z]{16,}={0,2}`, 'g');
const BASIC_PAIR = new RegExp(String.raw`${BASIC}([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9+/=])`, 'g');

/** A `Basic` value (base64, any length from four) that decodes to a printable `user:password`; a word of prose decodes to bytes that are not text. */
function redactBasicPair(match, encoded) {
  return /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(Buffer.from(encoded, 'base64').toString('latin1')) ? 'Basic [REDACTED]' : match;
}

/** The userinfo of a URL in one whitespace-free word, up to the last `@` of the word. One scan per word, so a long run cannot cost more than its length. */
function redactUserinfo(word) {
  const scheme = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//i.exec(word);
  if (!scheme) return redactSchemeless(word);
  // What stands before the first scheme is read on its own: `u:S@db?next=https://x` has its userinfo there (#8173).
  const head = redactSchemeless(word.slice(0, scheme.index));
  const after = scheme.index + scheme[0].length;
  const at = word.lastIndexOf('@');
  if (at < after) return `${head}${word.slice(scheme.index)}`;
  return `${head}${scheme[0]}[REDACTED]@${word.slice(at + 1)}`;
}

/**
 * `user:secret@host` with no scheme (`user:pw@db.example.test:5432`): a colon before the last `@` of the word, no `/` or `\\` before it
 * (so a path, an `image:tag@sha256:...` and `git@github.com:org/repo` stay), and a host after it. One scan per word.
 */
function redactSchemeless(word) {
  const at = word.lastIndexOf('@');
  if (at < 1) return word;
  if (!/^[A-Za-z0-9.-]+(?::\d{1,5})?(?![A-Za-z0-9:.-])/.test(word.slice(at + 1))) return word;
  const lead = /^["'(<\[{]*/.exec(word)[0].length;
  const before = word.slice(lead, at);
  if (before.indexOf(':') < 1 || /[/\\]/.test(before)) return word;
  return `${word.slice(0, lead)}[REDACTED]@${word.slice(at + 1)}`;
}

/**
 * Keep actionable git/gh/pnpm diagnostics, scrub credential-bearing URL, header, key=value and token forms, and bound the output.
 *
 * The order matters. Compatibility forms are normalised (NFKC) and then terminal escapes and control characters are removed, both
 * before anything is matched, so a token a terminal or a tool broke with one (`ghp_ab<SOH>cdEFGH`) is whole again and no tail of it survives. Redaction comes next, and
 * the bound last, so a secret is never cut in half by the bound and a cut never leaves a secret in front of it.
 *
 * `tail: true` keeps the LAST characters instead of the first: a failed install or build says why at its end.
 */
export function safeDiagnostic(value, { tail = false } = {}) {
  const raw = String(value ?? '');
  if (raw.length > INPUT_LIMIT) return `[not printed: the input is over ${INPUT_LIMIT} characters]`;
  // NFKC first: fullwidth and other compatibility forms (`ｐａｓｓｗｏｒｄ＝x`, `ｇｈｐ_...`) become the letters the rules read. Whatever it makes, the
  // escape and control strippers below see, so a token broken by an invisible character is whole again before it is matched.
  // A carriage return, a line or paragraph separator, an erase escape and the like are removed below, so a token it broke is whole again; that also joins the lines it separated, and a command's own word could then
  // be read as the command of the next line. So no -p or -u exception applies to text that held one (a progress line costs a message, never a secret).
  const lineJoined = LINE_JOINERS.test(raw.replace(COLOUR, ''));
  let text = raw
    .normalize('NFKC')
    .replace(ANSI, '')
    .replace(CONTROL, '')
    // A private key's body (PEM, OpenSSH, PGP), to its end line or to the end of the text. It runs FIRST: a key given as the value of a name or a flag (`password=-----BEGIN ...`) would otherwise keep its body, because the name's rule reads one word.
    // The words between the marker and PRIVATE are whole words (`(?:[A-Z]+\s+)*?`, not `[A-Z\s]*?`): the two overlapped on whitespace, which
    // made a long whitespace run after `-----BEGIN` or `-----END` quadratic (#8057).
    .replace(/-----BEGIN\s+(?:[A-Z]+\s+)*?PRIVATE\s+KEY(?:\s+BLOCK)?-----[\s\S]*?(?:-----END\s+(?:[A-Z]+\s+)*?PRIVATE\s+KEY(?:\s+BLOCK)?-----|$)/g, '[REDACTED]')
    // A header's whole value, whatever its scheme (`token`, `Basic`, `Bearer`, none), as a header, an assignment or a JSON key.
    // `\b` also matches after a hyphen, so `Proxy-Authorization:` and `Set-Cookie:` are these two rules.
    .replace(/\b(Authorization["']?\s*[:=])[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\b(Cookie["']?\s*[:=])[^\n]*/gi, '$1 [REDACTED]')
    // A Digest challenge response: its parameters (`Digest username="u", response="..."`) to the end of the line, before the scheme rule below
    // takes one word of them; and a bare `response=` of 32 or more hex digits (the MD5 and SHA-256 forms), which `response=200` is not.
    .replace(/\bDigest\s+(?=[A-Za-z]+\s*=)[^\n]*/g, 'Digest [REDACTED]')
    .replace(/(\bresponse\s*[=:]\s*)"?[0-9a-f]{32,}"?/gi, '$1[REDACTED]')
    .replace(/\b(Authorization\s+(?:Basic|Digest|Token|Negotiate))\s+\S+/gi, '$1 [REDACTED]')
    .replace(/\bBearer(?:\s*[:=]\s*|\s+)\S+/gi, 'Bearer [REDACTED]')
    // A bare `Basic <base64>`: eight or more base64 characters with a digit, `+`, `/` or `=` in them, so prose (`Basic installation`)
    // stays; and a digit-less one of sixteen or more letters with at least three capitals, which prose does not have.
    // The word is read in any case (`basic <base64>`, #8287); only the word is, so the capitals of the second rule still tell a value from prose.
    .replace(BASIC_LONG, 'Basic [REDACTED]')
    .replace(BASIC_CAPITALS, 'Basic [REDACTED]')
    // Any shorter run: only if it decodes to a printable `user:password` (a short value with a digit, `+` or `/` as well, #8287).
    .replace(BASIC_PAIR, redactBasicPair)
    // The userinfo of any URL scheme (https, ssh, postgresql, redis, mongodb+srv, ...), up to the LAST `@` of the word, so a
    // password with an unencoded `/` or `@` is covered too.
    .replace(/\S+/g, redactUserinfo)
    .replace(TOKENS, '[REDACTED]')
    // The lines after a `--password-stdin` line that are its input (a here-document, a quoted here-string over several lines, #8287); the line itself is the next rule's.
    .replace(/[\s\S]*/, redactStdinBodies)
    // Before the flag rules: `--password-stdin` is a secret name, and they would take `<<<` for its value and leave the secret.
    .replace(/[^\n]+/g, redactClientSecrets);
  // A flag and its value after a space: `--password X`, `--password "two words"`, `--pass X`, `--db_pass X` (a quote does not hide its tail).
  text = redactByName(text, FLAG_HEAD, FLAG_VALUE, { flags: true });
  // `--user=u:p`, `--proxy-user u:p`, then the short flags `-u user:pass`, `-p X` and mysql's `-pX` (see redactShortFlags).
  text = text.replace(new RegExp(`(^|\\s)(--user(?:\\s+|=)|--proxy-user(?:\\s+|=))${FLAG_VALUE}`, 'g'), '$1$2[REDACTED]');
  text = redactShortFlags(text, { keeps: !lineJoined });
  // `name=value`, `name: value`, `"name": "value"`, `env[name]=value`: the value of a secret name.
  text = redactByName(text, NAME_HEAD, VALUE, { keeps: keepsValue });
  // A signed URL's parameter, in a query string or not (`X-Amz-Signature` ends in `signature`; `X-Amz-Credential` and `X-Amz-Security-Token` are names with a secret word, the rule above).
  text = text.replace(/((?<![A-Za-z0-9])(?:sig|signature)=)[^\s&]+/gi, '$1[REDACTED]').trim();
  return tail ? text.slice(-DIAGNOSTIC_LIMIT).trim() : text.slice(0, DIAGNOSTIC_LIMIT).trim();
}
