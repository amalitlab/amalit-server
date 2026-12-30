/**
 * #9604: what a refusal of a person's own act tells the caller to do. A worker session's credential never does such an
 * act (minting a token, starting a run as its holder), and `--as-me` does not serve it from a bound worktree either: the
 * door refuses a request that still carries the session. So the refusal names a route that works, and never the flag.
 *
 * The sentence ends in "own credential." and the CLI's `personOnlyRefusal` reads the door out of the text before it
 * (amalit-cli#4680, `SessionCredentialHintFor`): keep that ending and the words "may not call <door>" as they are.
 * The route is the same one the CLI names: a shell outside a worker worktree with no worker session in its
 * environment, or the person's own login session.
 */
export const PERSON_ONLY_ROUTE =
  'A person does this with their own credential. Run it outside a worker worktree (a directory with no worker binding and no worker session in the environment), or from a login session.';
