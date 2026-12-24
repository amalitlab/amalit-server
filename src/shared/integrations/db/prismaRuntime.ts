/**
 * Prisma's error classes and `sql` without the generated client (hadron-server#8064).
 *
 * `generated/prisma/index.js` is over 2 MB, because it inlines the schema, and a module that only asks `instanceof` of a database
 * error or builds a raw statement does not need it. The classes live in `generated/prisma/runtime/library.js`, which the
 * generated client itself `require`s.
 *
 * **Load it with `require`, never `import`.** `instanceof` holds only if this is the same module instance the client required.
 * Under vitest an `import` of `library.js` is transformed into a second copy, whose classes no thrown error is an instance of.
 * `createRequire` reads Node's module cache, in tests and in production alike; `prismaRuntime8064.test.ts` pins it against
 * errors the client really throws. Types come from the client, so a caller sees what `Prisma.` gave it.
 */
import { createRequire } from 'node:module';
import type { Prisma } from '../../../generated/prisma/index.js';

/** The values of the client's `Prisma` namespace that need no schema. Write `prismaRuntime.sql` where the client offers `Prisma.sql`. */
export const prismaRuntime = (() => {
  const library = createRequire(import.meta.url)('../../../generated/prisma/runtime/library.js') as
    Pick<typeof Prisma, 'PrismaClientKnownRequestError' | 'PrismaClientUnknownRequestError' | 'PrismaClientValidationError'
      | 'PrismaClientInitializationError' | 'PrismaClientRustPanicError' | 'join' | 'empty'> & { sqltag: typeof Prisma.sql };
  return {
    PrismaClientKnownRequestError: library.PrismaClientKnownRequestError,
    PrismaClientUnknownRequestError: library.PrismaClientUnknownRequestError,
    PrismaClientValidationError: library.PrismaClientValidationError,
    PrismaClientInitializationError: library.PrismaClientInitializationError,
    PrismaClientRustPanicError: library.PrismaClientRustPanicError,
    sql: library.sqltag,
    join: library.join,
    empty: library.empty,
  };
})();
