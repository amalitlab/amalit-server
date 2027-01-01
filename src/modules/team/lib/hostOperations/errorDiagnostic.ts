/**
 * #7003, #7006: what a failed host operation may put in a log line: an error class from the fixed list of
 * `diagnosticErrorClass`, and the code of a known Prisma request error when it has the `P` and four digits shape. Never the
 * message, `meta`, stack, `name`, any other property or the error itself (a Prisma error can carry query metadata).
 */
import { prismaRuntime } from '../../../../shared/integrations/db/prismaRuntime.js';
import { diagnosticErrorClass } from '../../../core/lib/diagnosticErrorClass.js';

export function hostKeyErrorDiagnostic(thrown: unknown): string[] {
  // `instanceof` reads the prototype, which a hostile value (a revoked Proxy) makes throw: a log line must never turn a refusal or a record into a throw (#7002).
  let code: string[] = [];
  try {
    code = thrown instanceof prismaRuntime.PrismaClientKnownRequestError && /^P\d{4}$/.test(thrown.code) ? [thrown.code] : [];
  } catch {
    code = [];
  }
  return [diagnosticErrorClass(thrown), ...code];
}
