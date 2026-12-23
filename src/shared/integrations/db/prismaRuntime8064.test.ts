// hadron-server#8064: the classes of `prismaRuntime.ts` are the ones the client throws. Proved against real errors, under
// vitest's loader, before any module takes its classes from there.
import { beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../generated/prisma/index.js';
import { db } from './client.js';
import { cleanDb } from '../../test/helpers.js';
import * as runtime from './prismaRuntime.js';

describe('#8064 the error classes and sql without the generated client', () => {
  beforeEach(async () => {
    await cleanDb(db);
  });

  it('are the client namespace\'s own', () => {
    expect(runtime.PrismaClientKnownRequestError).toBe(Prisma.PrismaClientKnownRequestError);
    expect(runtime.PrismaClientUnknownRequestError).toBe(Prisma.PrismaClientUnknownRequestError);
    expect(runtime.sql).toBe(Prisma.sql);
  });

  it('match a known error the client throws', async () => {
    const error = await db.$queryRaw(runtime.sql`SELECT 1 / ${0}::int`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(runtime.PrismaClientKnownRequestError);
    expect((error as runtime.PrismaClientKnownRequestError).code).toBe('P2010');
  });

  it('match an unknown error the client throws', async () => {
    // A CHECK violation on a model write is not one of Prisma's coded errors.
    const error = await db.principal.create({ data: { name: 'Real.Violation', kind: 'org', status: 'active' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(runtime.PrismaClientUnknownRequestError);
  });
});
