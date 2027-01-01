/**
 * #8224: the one place a test builds a request {@link Context} by hand. The fields every context states (`workerCredential`, `roles`)
 * default here, so the next required field of `Context` is added to this one literal and not to every fixture that builds one. The
 * object is checked with `satisfies`, never cast: a field `Context` requires and this literal lacks is a compile error here.
 */
import type { Context } from '../api/graphql/schema/resolvers.helpers.js';

/** A caller that is nobody (no user, no App, no platform role) on `db`; `fields` state who the test's caller is. `db` is the last word. */
export function testContext(db: Context['db'], fields: Partial<Omit<Context, 'db'>> = {}): Context {
  return { workerCredential: null, roles: [], ...fields, db } satisfies Context;
}
