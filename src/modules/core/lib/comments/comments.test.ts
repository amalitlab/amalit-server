/** #1606 — the published comment fixture and the shared invariants SQL stay true to the code. */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { computeApprovalHash } from '../approvalHash.js';
import { runAsActor } from '../../../../shared/lib/requestActor.js';
import { assertNotCommentWrite, authorKeyOf, parseAuthorKey, validateBody, validateQuote, type CommentRefusalCode } from './index.js';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const fixture = JSON.parse(read('./comment.fixture.json'));

describe('comment.fixture.json (contract §7)', () => {
  it.each(fixture.authorKeys as any[])('author key: $name', async (row: any) => {
    const { workerId, agentId, userId, appId } = row.principal;
    const key = await runAsActor({ workerId, agentId }, () => authorKeyOf({ userId, appId }));
    expect(key).toBe(row.authorKey);
    if (key) expect(parseAuthorKey(key).kind).toBe(row.kind);
  });

  it('anchor hash is approval hash v1 over the target revision', () => {
    expect(computeApprovalHash(fixture.anchorHash.input)).toBe(fixture.anchorHash.anchorApprovalHash);
  });

  it('lists every comment refusal code the code can raise', () => {
    // A compile-time list: adding a code to CommentRefusalCode without adding
    // it here (and so to the fixture) fails to type-check.
    const codes: Record<CommentRefusalCode, true> = {
      COMMENT_TARGET_NOT_FOUND: true, COMMENT_NOT_FOUND: true, COMMENT_FORBIDDEN: true,
      COMMENT_TARGET_IS_COMMENT: true, COMMENT_MEMORY_NOT_COMMENTABLE: true, COMMENT_OPEN_THREAD_EXISTS: true,
      COMMENT_ANCHOR_REVISION_INVALID: true, COMMENT_ANCHOR_REVISION_UNAVAILABLE: true, COMMENT_NOT_AUTHOR: true,
      COMMENT_DELETED: true, COMMENT_NOT_TOP_LEVEL: true, COMMENT_THREAD_STATE: true,
      COMMENT_ADMIN_REQUIRED: true, COMMENT_IMPERSONATION_REFUSED: true, COMMENT_BODY_INVALID: true,
      COMMENT_MOVE_UNCOMMENTABLE: true, COMMENT_MERGE_FOLDS_THREADS: true, COMMENT_NOT_APPROVABLE: true,
    };
    const published = new Set(fixture.errors.map((e: { code: string }) => e.code));
    for (const code of Object.keys(codes)) expect(published).toContain(code);
  });
});

describe('validation and the generic-path gate', () => {
  it('bodies and quotes', () => {
    expect(validateBody('x')).toBe('x');
    expect(() => validateBody(' \n ')).toThrow(/empty/);
    expect(validateQuote('  ')).toBeNull();
    expect(validateQuote(undefined)).toBeNull();
  });

  it('refuses producing, removing and editing a comment; leaves other writes alone', () => {
    expect(() => assertNotCommentWrite(null, 'comment', 'create')).toThrow(/ROLE_GOVERNED/);
    expect(() => assertNotCommentWrite('comment', 'info', 'update')).toThrow(/turn a comment into/);
    expect(() => assertNotCommentWrite('comment', undefined, 'update')).toThrow(/change a comment/);
    expect(() => assertNotCommentWrite('info', 'task', 'update')).not.toThrow();
    expect(() => assertNotCommentWrite(undefined, undefined, 'create')).not.toThrow();
  });
});

describe('prisma/comment-invariants.sql', () => {
  it('is carried by the migrations (prod does not run post-push.sql)', () => {
    const invariants = read('../../../../../prisma/comment-invariants.sql');
    const dir = fileURLToPath(new URL('../../../../../prisma/migrations/', import.meta.url));
    const carriers = readdirSync(dir)
      .filter((d) => /_(comment_(nodes|rulings)|encrypted_comment_anchor_nullable|encrypted_anchor_hash_scrub|system_memories_commentable|include_edges_lifecycle|drop_node_mint_columns|edge_delete_governed_lookups)$/.test(d)).sort();
    // #6835: the newest carrier replaces ONLY hadron_edges_governed_immutable() (its CREATE adds the #5096 SET search_path, which the
    // canonical file leaves to the guard loop that post-push runs last); the whole file was last copied verbatim by #6254's migration.
    const newest = carriers.at(-1)!;
    expect(newest).toMatch(/_edge_delete_governed_lookups$/);
    const functionOf = (sql: string) => {
      const start = sql.indexOf('CREATE OR REPLACE FUNCTION hadron_edges_governed_immutable()');
      expect(start, 'the governed-edge function must be in the file').toBeGreaterThanOrEqual(0);
      return sql.slice(start, sql.indexOf('END $$;', start) + 'END $$;'.length);
    };
    const withoutSetClause = (sql: string) => sql.replace('LANGUAGE plpgsql SET search_path = public, pg_temp AS $$', () => 'LANGUAGE plpgsql AS $$');
    expect(functionOf(invariants)).toBe(withoutSetClause(functionOf(read(`../../../../../prisma/migrations/${newest}/migration.sql`))));
    // Past its header, the rest of the file is exactly what #6254's migration copied: only that function differs from it.
    const lastWhole = carriers.filter((d) => /_drop_node_mint_columns$/.test(d)).at(-1)!;
    const copied = read(`../../../../../prisma/migrations/${lastWhole}/migration.sql`);
    // A change to any OTHER function in the file fails this on purpose: it needs its own carrier migration and an edit here.
    // (The header comment names the carrying migrations and grows with each one; the statements start at the first rule.)
    const statements = (sql: string) => {
      const from = sql.indexOf('-- A comment is never approved');
      expect(from, 'the first rule of the file moved: update this marker').toBeGreaterThanOrEqual(0);
      return sql.slice(from);
    };
    expect(copied).toContain(statements(invariants).replace(functionOf(invariants), () => functionOf(copied)));
    expect(read('../../../../../prisma/post-push.sql')).toContain('\\ir comment-invariants.sql');
  });
});
