/**
 * hadron-server#7162 — how the server matches a GraphQL mount, in one place, for the request scope of the request line
 * (#7097) and for the large-body parser.
 *
 * Express serves `app.use('/graphql', …)` for `/graphql`, for any case of it, with or without a trailing slash and for
 * every subpath (`/graphql/x`), and never for `/graphqlx`. Both middlewares must agree with that, or a request gets one
 * of them and not the other (`/GraphQL` once got the request line and the 100 kB body limit).
 */

/**
 * The matcher for a list of mounts. Each mount is normalised once: lower-cased, trailing slashes dropped. A mount must
 * start with `/` and name a path below the root: a mount at `/` would claim every request, so it throws at server
 * creation, without a fallback, instead of matching only `/` as the old comparison did.
 */
export function graphqlMountMatcher(mounts: readonly string[]): (path: string) => boolean {
  const normalised = mounts.map((mount) => {
    if (!mount.startsWith('/')) throw new Error(`A GraphQL mount must start with "/": ${JSON.stringify(mount)}`);
    const stripped = mount.replace(/\/+$/, '').toLowerCase();
    if (stripped === '') throw new Error('A GraphQL mount cannot be the root: it would claim every path (mount /graphql or a module path instead)');
    return stripped;
  });
  return (path) => {
    const lower = path.toLowerCase();
    return normalised.some((mount) => lower === mount || lower.startsWith(`${mount}/`));
  };
}
