/**
 * #9543 (refs #9517, #9342): the number of statements a query ran is not a stable measure of how many LOOKUPS it made, because Prisma
 * merges `findUnique` calls issued in the same tick into one `... WHERE "t"."id" IN ($1,$2) OFFSET $3` statement and runs them as two
 * (`WHERE ("t"."id" = $1 AND 1=1) LIMIT $2 OFFSET $3`) when they land in different ticks: the same code answered 51 or 52 statements.
 * `countLookups` counts a batched by-id read of n ids as n lookups, so a merged and an unmerged run agree, and a read per row still
 * shows (the N+1 shape the page test guards).
 */
import { describe, expect, it } from 'vitest';
import { countLookups, lookupsOf } from './statementLookups9543.js';

const COLS = '"public"."apps"."id", "public"."apps"."name"';
const batched = (n: number) => `SELECT ${COLS} FROM "public"."apps" WHERE "public"."apps"."id" IN (${Array.from({ length: n }, (_, i) => `$${i + 1}`).join(',')}) OFFSET $${n + 1}`;
const single = `SELECT ${COLS} FROM "public"."apps" WHERE ("public"."apps"."id" = $1 AND 1=1) LIMIT $2 OFFSET $3`;

describe('#9543 countLookups', () => {
  it('a batched read of two ids and two single reads count the same', () => {
    expect(countLookups([batched(2)])).toBe(2);
    expect(countLookups([single, single])).toBe(2);
    expect(countLookups([batched(2)])).toBe(countLookups([single, single]));
  });

  it('a batched read of n ids is n lookups; one id is one', () => {
    for (const n of [1, 2, 3, 7]) expect(lookupsOf(batched(n)), String(n)).toBe(n);
    expect(lookupsOf(single)).toBe(1);
  });

  it('a read without the batched by-id shape is one lookup, whatever it holds: a list read, a count, a join, an IN on another column', () => {
    for (const s of [
      'SELECT "public"."org_members"."id" FROM "public"."org_members" LEFT JOIN "public"."organizations" AS "j1" ON 1=1 WHERE "public"."org_members"."organization_id" IN ($1,$2,$3)',
      'SELECT COUNT(*) AS "_count$_all" FROM (SELECT "public"."apps"."id" FROM "public"."apps" WHERE "public"."apps"."id" IN ($1,$2,$3)) AS "sub"',
      `SELECT ${COLS} FROM "public"."apps" WHERE "public"."apps"."organization_id" IN ($1,$2) OFFSET $3`,
      `SELECT ${COLS} FROM "public"."apps" WHERE "public"."apps"."id" IN ($1,$2,$3)`, // a findMany({ in }): one statement however many ids
      'INSERT INTO "public"."apps" ("id") VALUES ($1)',
    ]) expect(lookupsOf(s), s).toBe(1);
  });

  it('a different table in the IN is still the same shape (the table is read from the statement)', () => {
    expect(lookupsOf('SELECT "public"."agents"."id" FROM "public"."agents" WHERE "public"."agents"."id" IN ($1,$2,$3) OFFSET $4')).toBe(3);
  });

  it('an N+1 still shows: a read per row adds a lookup per row, merged or not', () => {
    const base = [single];
    expect(countLookups([...base, batched(5)])).toBe(countLookups([...base, single, single, single, single, single]));
    expect(countLookups([...base, batched(5)])).toBeGreaterThan(countLookups(base));
  });

  it('an empty run is zero', () => {
    expect(countLookups([])).toBe(0);
  });
});
