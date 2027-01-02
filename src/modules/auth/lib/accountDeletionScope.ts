/**
 * amalit-server#8936 (S11) — the words of "Delete my account" on a server that has joined a registry. The reference wording the portal, the apps
 * and the docs site copy (`docs/engineering/registry-mode.md`); the confirmation page and the mail after an administrator's deletion use the
 * same sentences. The server says only what it knows: it issued a link to each server it names, and does not know the link was used.
 * Nothing here promises that an account elsewhere is deleted: deleting is per server (D-2026-12-25-006, -010, -011).
 */

/** The person deletes their own account (the confirmation page). */
export const SELF_SCOPE_SENTENCE = 'This deletes your account on this server only. Accounts on other Amalit servers are not affected.';
/** An administrator deletes someone else's account (the confirmation page): no list, the person gets it by mail. */
export const ADMIN_SCOPE_SENTENCE = 'This deletes the account on this server only.';
/** The name stays released here: true for every account, with or without a receipt (Victor's FIT, #8936). It says nothing about the registry. */
export const NAME_KEPT_SENTENCE = 'Nobody else gets your name on this server.';
/** The label of the list of servers a link was issued to. */
export const LINKED_SERVERS_LABEL = 'You asked for a link from here to';
/** How many servers the confirmation page and the mail name; the rest are counted, "and N more" (amalit-server#10119). */
export const LINKED_SERVERS_CAP = 20;
/** The first {@link LINKED_SERVERS_CAP} of the list, and how many are left out. */
export function cappedLinkedServers<T>(servers: readonly T[]): { shown: T[]; more: number } {
  return { shown: servers.slice(0, LINKED_SERVERS_CAP), more: Math.max(0, servers.length - LINKED_SERVERS_CAP) };
}
/** What to do about an account on one of them. */
export const LINKED_SERVERS_ADVICE = 'If you have an account on any of these servers, sign in there to delete it too.';
