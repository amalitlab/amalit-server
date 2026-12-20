/**
 * #7381, #7439: amalit-cli v2 renamed the binary `hadron` to `amalit`, so a hint that tells a person or an agent to run
 * the old binary with a command names one that is not installed on a fresh host. This holds the rewrite: no tracked file
 * of the repository (source, scripts, docs, SQL, GraphQL, JSON; the extensions below) may quote the old binary followed by
 * a CLI command. The scan reads the whole repository, not `src/` alone.
 *
 * What does not match, by construction: `[hadron chat]` (the chat line prefix, cor:agt:080:26), the `hadron_*` MCP tool
 * names (cor:api:020:01), `hrn:` and `hadronmemory.com` (cor:urn:010:01), `x-hadron-memory-keys` and a slash command such
 * as Slack's `/hadron find`: the lookbehind skips a name that continues a path, a word, a bracket, a dot or a dash.
 * Flag-first forms (the old binary, then `--server <url>`, then the command) match too.
 *
 * The commands come from `fixtures/amalitCliCommands.json`, a pinned copy of the CLI's command table (sha256 below; no
 * network read). A line that must keep the old text is listed in KEEPS with the matched text, how many lines carry it, and
 * why: a new line quoting the old binary fails, and so does an entry whose text is gone or whose count moved. The scripts
 * under `scripts/` still run the old binary until the switch to `amalit` (QSG = A, #7469): when that lands, their entries
 * go from this list.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const TABLE_FILE = join(import.meta.dirname, 'fixtures', 'amalitCliCommands.json');
const TABLE_SHA256 = '8e9b434d271f71054467a118ce664d71bd904c30956473526ae03c5a7894537d';
const table = JSON.parse(readFileSync(TABLE_FILE, 'utf8')) as { commands: string[]; legacyCommands: string[] };
const VERBS = [...table.commands, ...table.legacyCommands].map((v) => v.replace(/[-]/g, '\\-')).join('|');
const OLD = 'had' + 'ron';
/** The old binary, optional flags in front of the command, then a command of the table. */
const CLI_HINT = new RegExp(`(?<![/\\w\\[.-])${OLD}(?:\\s+--?[\\w-]+(?:[ =]\\S+)?)*\\s+(?:${VERBS})(?![\\w-])`);
const CLI_HINT_ALL = new RegExp(CLI_HINT.source, 'g');
const EXTENSIONS = /\.(ts|mts|mjs|js|json|md|sql|graphql|sh|ya?ml)$/;
const SKIP = (path: string) => path.startsWith('src/generated/') || path === 'pnpm-lock.yaml';

/** `text` is what the old binary's name is followed by on the line (up to and including the command), so this file never quotes it. */
type Keep = { file: string; text: string; lines: number; why: string };
const LEGACY_SKILL = 'the legacy generated-by line a pre-rename skill file carries, which the parser still reads (#7381)';
const SCRIPT_WHY = 'the host script still runs or quotes the old binary until it switches to amalit (QSG = A, #7469)';
const KEEPS: Keep[] = [
  { file: 'docs/engineering/reference-boot-prompt-4228.md', text: ' team', lines: 2, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'docs/engineering/reference-boot-prompt-4228.md', text: ' agent', lines: 5, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'docs/engineering/reference-boot-prompt-4228.md', text: ' node', lines: 1, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'docs/engineering/reference-boot-prompt-4228/core.md', text: ' team', lines: 6, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'docs/engineering/reference-boot-prompt-4228/core.md', text: ' memory', lines: 1, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'docs/engineering/reference-boot-prompt-4228/core.md', text: ' node', lines: 2, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'docs/engineering/reference-boot-prompt-4228/core.md', text: ' agent', lines: 1, why: 'a historical reference copy of the #4228 boot prompt, quoted as it was written' },
  { file: 'prisma/migrations/20260919170000_backfill_node_role/migration.sql', text: ' node', lines: 1, why: 'a comment in an applied migration, never edited' },
  { file: 'prisma/migrations/20260919170000_backfill_node_role/migration.sql', text: ' spec', lines: 1, why: 'a comment in an applied migration, never edited' },
  { file: 'prisma/migrations/20260920010000_drop_org_skill_prefix/migration.sql', text: ' skill', lines: 1, why: 'a comment in an applied migration, never edited' },
  { file: 'scripts/check-sdl-spec-citations.mjs', text: ' spec', lines: 1, why: SCRIPT_WHY },
  { file: 'scripts/e2e/README.md', text: ' --server http://localhost:18400 auth', lines: 1, why: 'the E2E stack README documents a host call; moves with the host scripts (#7469)' },
  { file: 'scripts/e2e/README.md', text: ' --server http://localhost:18400 memory', lines: 1, why: 'the E2E stack README documents a host call; moves with the host scripts (#7469)' },
  { file: 'scripts/lib/openTaskLine.test.ts', text: ' team', lines: 2, why: SCRIPT_WHY },
  { file: 'scripts/lib/openTaskLine.ts', text: ' team', lines: 2, why: SCRIPT_WHY },
  { file: 'scripts/merge-train-operator-close-out-train6052.test.ts', text: ' team', lines: 10, why: SCRIPT_WHY },
  { file: 'scripts/merge-train-operator-reject-invalid-tasks6052.test.ts', text: ' team', lines: 3, why: SCRIPT_WHY },
  { file: 'scripts/merge-train.mjs', text: ' team', lines: 9, why: SCRIPT_WHY },
  { file: 'scripts/merge-train.mjs', text: ' agentic-usage', lines: 1, why: SCRIPT_WHY },
  { file: 'scripts/merge-train5907.test.ts', text: ' team', lines: 1, why: SCRIPT_WHY },
  { file: 'scripts/merge-train6179.test.ts', text: ' team', lines: 2, why: SCRIPT_WHY },
  { file: 'scripts/merge-train6182.test.ts', text: ' team', lines: 3, why: SCRIPT_WHY },
  { file: 'scripts/merge-train6651.test.ts', text: ' team', lines: 1, why: SCRIPT_WHY },
  { file: 'scripts/orca-attention-router/README.md', text: ' team', lines: 3, why: SCRIPT_WHY },
  { file: 'scripts/orca-attention-router/router.ts', text: ' team', lines: 2, why: SCRIPT_WHY },
  { file: 'scripts/orca-attention-router/testdata/screen-verdicts.json', text: ' node', lines: 2, why: SCRIPT_WHY },
  { file: 'scripts/refresh-sdl-spec-citation-snapshot.mjs', text: ' spec', lines: 5, why: SCRIPT_WHY },
  { file: 'scripts/ticker-wake/README.md', text: ' team', lines: 7, why: SCRIPT_WHY },
  { file: 'scripts/ticker-wake/ticker-wake.test.ts', text: ' team', lines: 21, why: SCRIPT_WHY },
  { file: 'scripts/ticker-wake/ticker-wake.ts', text: ' team', lines: 9, why: SCRIPT_WHY },
  { file: 'scripts/ticker-wake/ticker-wake.ts', text: ' api', lines: 1, why: SCRIPT_WHY },
  { file: 'src/modules/platform/lib/runner/tools/searchTools.test.ts', text: ' memory', lines: 3, why: 'a web search query for the product name, not a CLI command' },
  { file: 'src/modules/platform/lib/runner/tools/webPollTools.ts', text: ' secret', lines: 1, why: 'names the product\'s secret store, not a CLI command (#7381 blind P3-4)' },
  { file: 'src/modules/platform/lib/skilldoc/__fixtures__/skilldoc-fixtures.json', text: ' skill', lines: 24, why: LEGACY_SKILL },
  { file: 'src/modules/platform/lib/skilldoc/header7381.test.ts', text: ' skill', lines: 4, why: LEGACY_SKILL },
  { file: 'src/modules/platform/lib/skilldoc/render.ts', text: ' skill', lines: 1, why: LEGACY_SKILL },

];

function tracked(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
  return out.split('\0').filter((p) => p && EXTENSIONS.test(p) && !SKIP(p));
}

/** Every line that quotes the old binary with a command: `file\tmatched text` -> the lines that carry it. */
function scan(): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const file of tracked()) {
    readFileSync(join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
      for (const m of new Set([...line.matchAll(CLI_HINT_ALL)].map((x) => x[0].replace(/\s+/g, ' ')))) {
        const key = `${file}\t${m}`;
        (found.get(key) ?? found.set(key, []).get(key)!).push(i + 1);
      }
    });
  }
  return found;
}

describe('#7381 / #7439 no file quotes the retired old CLI binary with a command', () => {
  it('finds no such line in the repository apart from the kept ones, each pinned by its matched text and count', () => {
    const found = scan();
    const kept = new Map(KEEPS.map((k) => [`${k.file}\t${OLD}${k.text}`, k]));
    const problems: string[] = [];
    for (const [key, lines] of found) {
      const keep = kept.get(key);
      if (!keep) problems.push(`NEW ${key.replace('\t', ': ')} (lines ${lines.slice(0, 5).join(', ')})`);
      else if (keep.lines !== lines.length) problems.push(`COUNT ${key.replace('\t', ': ')} is on ${lines.length} lines, pinned ${keep.lines}`);
    }
    for (const [key, keep] of kept) if (!found.has(key)) problems.push(`STALE ${keep.file}: "${OLD}${keep.text}" is gone; remove its entry`);
    expect(problems).toEqual([]);
  });

  it('every kept entry says why', () => {
    expect(KEEPS.filter((k) => k.why.length < 10)).toEqual([]);
    expect(new Set(KEEPS.map((k) => `${k.file}\t${k.text}`)).size).toBe(KEEPS.length);
    expect(KEEPS.filter((k) => !/^ \S/.test(k.text))).toEqual([]);
  });

  it('the command table is the pinned copy, and it still holds every command the hard-coded list of #7381 had', () => {
    expect(createHash('sha256').update(readFileSync(TABLE_FILE)).digest('hex')).toBe(TABLE_SHA256);
    const all = new Set([...table.commands, ...table.legacyCommands]);
    for (const v of ['team', 'node', 'auth', 'spec', 'agent', 'session', 'skill', 'login', 'init', 'upgrade', 'orca', 'coding', 'task', 'mcp', 'access', 'api', 'edge', 'secret', 'question', 'org']) {
      expect(all.has(v), v).toBe(true);
    }
  });

  it('the pattern catches a hint (positive controls), including a flag in front of the command', () => {
    for (const hint of [
      `run \`${OLD} team session start\``,
      `${OLD} --server http://localhost:18400 auth whoami`,
      `HADRON_TOKEN="$T" ${OLD} --server http://localhost:18400 memory list`,
      `${OLD} --json team task mine`,
      `${OLD} -v spec get x`,
      `(CLI: ${OLD} session start)`,
      `${OLD} agentic-usage`,
    ]) expect(CLI_HINT.test(hint), hint).toBe(true);
  });

  it('the pattern leaves the names that must stay (negative controls)', () => {
    for (const keep of [
      `[${OLD} chat] 1 for Kit`,
      `${OLD}_start_session`,
      `hrn:node:${OLD}memory.com:dev:preflight`,
      `x-${OLD}-memory-keys`,
      `realm="${OLD}"`,
      `https://${OLD} memory.com`,
      `the Slack command /${OLD} find`,
      `the ${OLD}-cli repository`,
    ]) expect(CLI_HINT.test(keep), keep).toBe(false);
  });
});
