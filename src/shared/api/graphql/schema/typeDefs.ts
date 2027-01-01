/**
 * The schema base (hadron-server#6153, slice Y): the scalars every part of the schema text uses. They belong to
 * no module, so they live here beside the DateTime scalar's implementation (dateTimeScalar.ts). The composition
 * puts this text in front of the whole schema (/graphql) and in front of each module's part where a module is
 * served at its own endpoint.
 *
 * No backticks inside the text (the file is one template literal).
 */
/**
 * The one sentence every `<field>Page` description uses for its size arguments (#9569). It is a literal in this file because the SDL
 * export's import closure is fixed (`scripts/sdl-export-files.txt`): a module's typeDefs may import it, nothing else. What it says is what
 * `pageArgs` in `shared/api/graphql/pageBounds.ts` does, and `typeDefs.pageDescriptions9569.test.ts` holds the two together.
 * No backticks and no dollar sign inside (it is interpolated into template literals).
 */
export const PAGE_ARGS_TEXT =
  'limit defaults to 20 (also when null); 0 counts only, and so does a negative limit; over 200 is served as 200. offset defaults to 0 (also when null); a negative offset is 0.';

export const baseTypeDefs = `#graphql
  scalar JSON

  """
  A timestamp string, e.g. '2026-07-30T12:34:56.789Z'.

  Guaranteed parseable by Date.parse / new Date(). Values Amalit mints are
  ISO 8601 UTC; a value passed through from an external provider (calendar,
  mail, drive) keeps that provider's representation, which may carry a
  non-UTC offset — so compare instants, don't compare these as strings.

  Issue #205: date fields used to be declared String and fed a Prisma Date,
  which graphql-js coerced through Date.valueOf() into epoch milliseconds
  ('1716943200000') — a value new Date() parses as Invalid Date. This scalar
  makes that shape unrepresentable, so no client needs to sniff the format.

  Output-only today: date-valued arguments remain String.
  """
  scalar DateTime
`;
