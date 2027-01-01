/**
 * amalit-server#6332 Slice A (A1): the one access function is the only door to the chatbot's saved values (the security
 * brief's first point), and nobody writes a value by hand (acceptance 13, the door inventory).
 *
 * A source scan over every tracked production file under `src/`: only `access.ts` and `store.ts` of this folder may name the
 * Prisma delegate (`chatbotValue`) or the table (`chatbot_values`). The schema, the invariants file, migrations and the ops
 * scripts under `scripts/` (the copied-database tools, which list every table) are not served code. A new reader or writer
 * joins `store.ts`, and its access is `access.ts`'s; it never queries the table itself.
 *
 * Named exceptions: the member split's table fence ({@link SPLIT_EXECUTOR}, #6332 A6), and {@link AUDIT_INVENTORIES}: the account merge's audit-actor registry names the table to rewrite who
 * saved a value (`created_by`, `updated_by`) to the surviving account. It never reads or writes a value. Likewise the Agent
 * purge's cascade-key inventory (#6616) names the table's two cascade keys; its count of what a purge removes goes through
 * `store.ts`.
 *
 * No GraphQL or MCP door writes a value: the SDL and the MCP tool list name no mutation or tool for it.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../../../', import.meta.url);
const tracked = execFileSync('git', ['ls-files', '-z', 'src'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const production = tracked.filter((f) => /\.(ts|mts|js|mjs)$/.test(f) && !/\.test\.|\/test\/|\.d\.ts$/.test(f));
const DOORS = new Set(['src/modules/platform/lib/chatbotValues/access.ts', 'src/modules/platform/lib/chatbotValues/store.ts']);
/** Files that name the table in an inventory of columns, never to read or write a value. */
const AUDIT_INVENTORIES = new Set(['src/modules/auth/controller/operations/mergeUsers.ts', 'src/modules/platform/lib/agentPurge/purge.ts']);
/** #6332 A6: the offline App-member split names the table only in its list of tables to fence; it reads and moves values through store.ts. */
const SPLIT_EXECUTOR = 'src/modules/platform/admin/appMemberSplitExecutor.ts';
const NAMES = /\bchatbotValues?\b(?!\/)|\bchatbot_values\b|\bChatbotValue\b/;

describe('#6332 A1 the only door', () => {
  it('no production file but access.ts and store.ts names the table or its delegate', () => {
    const offenders = production
      .filter((f) => !DOORS.has(f) && !AUDIT_INVENTORIES.has(f) && f !== SPLIT_EXECUTOR)
      .filter((f) => {
        const text = readFileSync(new URL(f, root), 'utf8');
        // An import path into the folder (`chatbotValues/store.js`) is a use of the door, not of the table.
        return text.split('\n').some((line) => NAMES.test(line.replace(/['"][^'"]*chatbotValues\/[^'"]*['"]/g, '')));
      });
    expect(offenders).toEqual([]);
  });

  it('the member split names the table only in its table fence (#6332 A6)', () => {
    const text = readFileSync(new URL(SPLIT_EXECUTOR, root), 'utf8');
    const lines = text.split('\n').filter((line) => NAMES.test(line.replace(/['"][^'"]*chatbotValues\/[^'"]*['"]/g, '')));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^export const SPLIT_LOCKED_TABLES:readonly string\[\]=\[/);
  });

  it('the merge names only the audit-actor columns of the table and the ids and write times its freshness check compares', () => {
    const text = readFileSync(new URL('src/modules/auth/controller/operations/mergeUsers.ts', root), 'utf8');
    expect(text.split('\n').filter((l) => NAMES.test(l)).map((l) => l.trim())).toEqual([
      "chatbot_values: ['created_by', 'updated_by'],",
      // #6332 Slice B: the merge's stale-snapshot check (findings:serializable-advisory-wait-keeps-old-snapshot) compares
      // row ids and write times about the two accounts; it reads no value, key or place. The move itself is store.ts's.
      "SELECT 'chatbot:' || id || ':' || updated_at::text FROM chatbot_values WHERE user_id IN (${sourceUserId}, ${targetUserId})",
    ]);
  });

  it('the purge inventory names only the cascade keys of the table', () => {
    const text = readFileSync(new URL('src/modules/platform/lib/agentPurge/purge.ts', root), 'utf8');
    expect(text.split('\n').filter((l) => NAMES.test(l.replace(/['"][^'"]*chatbotValues\/[^'"]*['"]/g, ''))).map((l) => l.trim())).toEqual([
      "'chatbot_values.memory_id': 'CHATBOT_VALUE',",
      "'chatbot_values.channel_id': 'CHATBOT_VALUE',",
    ]);
  });

  it('the scan sees the doors themselves (so a renamed delegate cannot pass it vacuously)', () => {
    for (const f of DOORS) expect(NAMES.test(readFileSync(new URL(f, root), 'utf8'))).toBe(true);
  });
});

describe('#6332 A1 nobody writes by hand (acceptance 13)', () => {
  it('no GraphQL type, mutation or MCP tool names a chatbot value', () => {
    const surface = production.filter((f) => /\/api\/graphql\/|\/mcp\//.test(f));
    const hits = surface.filter((f) => /chatbot.?value/i.test(readFileSync(new URL(f, root), 'utf8')));
    expect(hits).toEqual([]);
  });
});
