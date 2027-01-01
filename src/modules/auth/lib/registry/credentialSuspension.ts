/**
 * amalit-server#9623 (QAQS = a, Holger 2026-12-30; hrn:node:hadronmemory.com:specs:cor:urn:010:06) — what a suspension
 * does to a credential that already exists. On a server whose policy is `block`, a person the registry suspended is
 * refused everything they do here, with HTTP 403 `ACCOUNT_SUSPENDED`: their sign-in session (the bearer JWT and the
 * cookie of the server's own pages), their API keys (one an OAuth client got included), a worker session credential they
 * hold, the key of an App they own, and their impersonation of someone else. Whose suspension counts is the person behind
 * the credential: the holder of a worker credential, the owner of a person-owned App, the ADMIN of an impersonation (the
 * person impersonated does not count, so support can still help them). An organization's App key is nobody's person.
 *
 * Judged only on a credential that is otherwise valid: a wrong, ended or revoked one is answered as today, so nobody
 * learns of a suspension without holding a credential of the person. Nothing is ended or revoked: the same credential
 * works again from the request after the lift. On an island, and with the policy `ignore`, nothing is refused.
 *
 * Every check reads the column the feed sets (`users.registry_suspended_at`) on the row the resolver already reads, so it
 * adds no query and makes no registry call. The list of places that resolve a credential is pinned by
 * `src/composition/test/suspensionGateInventory9623.test.ts`.
 */
import type { Response } from 'express';
import { registrySuspensionPolicy } from '../../../../shared/lib/registryConfig.js';
import { authNeeds } from '../../needs.js';
import { AccountSuspended } from './signInGate.js';

export { AccountSuspended };

/** The answer's message and code, the same on every surface (the sign-in gate's refusal answers the same). */
export const ACCOUNT_SUSPENDED_BODY = Object.freeze({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' as const });

/** Does a suspension stop anything here? Not on an island, and not with the policy `ignore`. */
export function suspensionBlocks(): boolean {
  return authNeeds.use('registryMode')() !== 'island' && registrySuspensionPolicy() !== 'ignore';
}

/**
 * Is the person of this user row suspended here, so that their credential is refused? `row` is the row the caller has
 * already read (select `registrySuspendedAt` and `localSuspendedAt` with what it reads); `null` or `undefined` is no person
 * and is never suspended.
 *
 * Two marks, each of its own (amalit-server#9738): the registry's counts only where a suspension blocks (not on an island,
 * not with the policy `ignore`); this server's own (`localSuspendedAt`, set by a platform administrator's Suspend on this
 * server) counts everywhere, since it is this server's own decision. Neither lifts the other.
 */
export function isSuspendedHere(
  row: { registrySuspendedAt: Date | null; localSuspendedAt: Date | null } | null | undefined,
): boolean {
  if (row == null) return false;
  return row.localSuspendedAt != null || (row.registrySuspendedAt != null && suspensionBlocks());
}

/** Answers 403 `ACCOUNT_SUSPENDED` on `res` when `error` is the refusal, and says whether it did. For Express catches. */
export function respondAccountSuspended(res: Response, error: unknown): boolean {
  if (!(error instanceof AccountSuspended)) return false;
  if (!res.headersSent) res.status(403).json(ACCOUNT_SUSPENDED_BODY);
  return true;
}
