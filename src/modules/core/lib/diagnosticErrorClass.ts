/**
 * #7003: the error class a diagnostic log line may name, moved out of `signingKeyUse5815.ts` (#6636) so `team`'s host-key
 * logging can use the same fixed list without importing a resolver file (the #3539 closure test forbids that edge).
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { prismaRuntime } from '../../../shared/integrations/db/prismaRuntime.js';

/** The classes the settlement diagnostic may name. A fixed list: an error's own `name`, `code` or constructor is never read. */
const DIAGNOSTIC_ERROR_CLASSES = [
  ['PrismaClientKnownRequestError', prismaRuntime.PrismaClientKnownRequestError],
  ['PrismaClientUnknownRequestError', prismaRuntime.PrismaClientUnknownRequestError],
  ['PrismaClientValidationError', prismaRuntime.PrismaClientValidationError],
  ['PrismaClientInitializationError', prismaRuntime.PrismaClientInitializationError],
  ['PrismaClientRustPanicError', prismaRuntime.PrismaClientRustPanicError],
  ['TypeError', TypeError],
  ['RangeError', RangeError],
  ['ReferenceError', ReferenceError],
  ['SyntaxError', SyntaxError],
  ['Error', Error],
] as const;

export function diagnosticErrorClass(thrown: unknown): string {
  // `instanceof` reads the prototype, which a hostile value (a revoked Proxy) makes throw: the diagnostic must never fail the settlement (#7002).
  try {
    return DIAGNOSTIC_ERROR_CLASSES.find(([, type]) => thrown instanceof type)?.[0] ?? 'NonError';
  } catch {
    return 'NonError';
  }
}
