/**
 * #7110: the addresses a production server must be given.
 *
 * The server names no host of its own in code: whoever runs it has their own domain. These variables have no default
 * that could be right in production (`localhost` for the two URLs, none for the mail addresses), so a missing one is a
 * refused boot rather than links, redirects or mail that point nowhere or at somebody else.
 *
 * Presence only. The shape of `BASE_URL` is validated by `src/modules/auth/auth/oauth.ts`, that of `FRONTEND_URL` by
 * `portalUrl.ts`. Development and test boot without any of them.
 */

const ALWAYS = ['BASE_URL', 'FRONTEND_URL'];
/** Needed only by a server that sends mail, which is one with a mail provider key. */
const WITH_MAIL = ['EMAIL_FROM', 'CONTACT_EMAIL'];

/** Refuse a production boot that lacks an address, naming every missing variable at once and never a value. */
export function assertProductionAddresses(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const required = env.RESEND_API_KEY ? [...ALWAYS, ...WITH_MAIL] : ALWAYS;
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length === 0) return;
  throw new Error(
    `Production refuses to boot without its own addresses; not set: ${missing.join(', ')}. ` +
      'See docs/engineering/environment-variables.md.',
  );
}
