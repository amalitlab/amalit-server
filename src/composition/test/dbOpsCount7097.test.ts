/**
 * hadron-server#7097 — the database client counts every Prisma operation run inside a work scope, interactive
 * transactions included (the plan marked that unverified), and nothing outside one.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { newWorkScope, runInChildWorkScope, runInWorkScope } from '../../shared/lib/telemetry/workScope.js';

beforeEach(async () => {
  await cleanDb(db);
  for (const n of [1, 2, 3]) await db.user.create({ data: { id: generateId(), githubId: 709700 + n, githubUsername: `ops-${n}` } });
});

describe('#7097 database operations in a work scope', () => {
  it('counts operations and rows: a list by its length, a single row as one, a count as none', async () => {
    const scope = newWorkScope('graphql');
    await runInWorkScope(scope, async () => {
      await db.user.findMany({ where: { githubUsername: { startsWith: 'ops-' } } });
      await db.user.findFirst({ where: { githubUsername: 'ops-1' } });
      await db.user.count();
    });
    expect(scope).toMatchObject({ dbOps: 3, dbRows: 4 });
    expect(scope.dbMs).toBeGreaterThan(0);
  });

  it('counts the operations of an interactive transaction and of a batch transaction', async () => {
    const scope = newWorkScope('graphql');
    await runInWorkScope(scope, async () => {
      await db.$transaction(async (tx) => {
        await tx.user.findMany({ where: { githubUsername: { startsWith: 'ops-' } } });
        await tx.user.update({ where: { githubId: 709701 }, data: { name: 'x' } });
      });
      await db.$transaction([db.user.count(), db.user.findMany({ take: 1 })]);
    });
    expect(scope.dbOps).toBe(4);
    expect(scope.dbRows).toBe(3 + 1 + 0 + 1);
  });

  it('counts a failing operation, a raw query, and a child scope into its parent too', async () => {
    const scope = newWorkScope('mcp');
    await runInWorkScope(scope, async () => {
      await db.$queryRaw`SELECT 1 AS one`;
      await runInChildWorkScope(async () => {
        await expect(db.user.update({ where: { githubId: -1 }, data: { name: 'x' } })).rejects.toThrow();
      });
    });
    expect(scope.dbOps).toBe(2);
    expect(scope.children).toHaveLength(1);
    expect(scope.children[0]).toMatchObject({ dbOps: 1, dbRows: 0 });
    expect(scope.children[0].durationMs).toBeGreaterThan(0);
  });

  it('counts nothing outside a scope', async () => {
    const scope = newWorkScope('graphql');
    await db.user.findMany();
    expect(scope.dbOps).toBe(0);
  });
});
