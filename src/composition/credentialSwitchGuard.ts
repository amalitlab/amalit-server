/**
 * #7701 item 4 (#1880): the switch `WORKER_SESSION_CREDENTIAL_ENABLED` is safe to turn on only on a server where the
 * credential is a boundary: where the register's `sessionCredentialReach` (S4, `core/needs.ts`) narrows a credential's
 * caller. The access rules are a required slot, so a server without them does not start at all; this asks the rule
 * itself, so a register whose S4 entry is missing or does not apply to a credential's caller refuses the start instead
 * of accepting credentials that reach everything their holder does. With the switch on it says so, once, at the start.
 *
 * It proves the rule is registered and applies, not what it allows: the start has no database to ask it with (#7701, blind
 * P3). What the rule allows is S4's own tests' to prove (`sessionCredentialReach`).
 */
import { memoryAccessRules } from '../modules/core/lib/auth/memoryAccessRules.js';
import { workerSessionCredentialEnabled } from '../modules/platform/lib/workerSessionCredential.js';
import type { AuthContext } from '../modules/auth/middleware/auth.js';

/** A caller with a worker session's credential, only for asking the rule whether it applies; never used to authorize. */
const PROBE = { userId: 'switch-guard', roles: [], workerCredential: { id: 'switch-guard', sessionId: 'switch-guard', workerId: 'switch-guard' } } satisfies AuthContext;

export class CredentialSwitchUnsafe extends Error {}

/** Throws {@link CredentialSwitchUnsafe} when the switch is on and S4's rule does not narrow a credential's caller. */
export function assertCredentialSwitchSafe(log: (line: string) => void = console.log): void {
  if (!workerSessionCredentialEnabled()) return;
  const rule = memoryAccessRules().sessionCredentialReach;
  if (!rule || typeof rule.allows !== 'function' || !rule.appliesTo(PROBE)) {
    throw new CredentialSwitchUnsafe(
      'WORKER_SESSION_CREDENTIAL_ENABLED is on, but this server\'s access rules do not narrow a worker session\'s credential (sessionCredentialReach, #1880 S4): refusing to start. Turn the switch off or deploy a server with S4.',
    );
  }
  log('worker session credentials: ACCEPTED on this server (WORKER_SESSION_CREDENTIAL_ENABLED=true; an S4 reach rule is registered and applies to a credential)');
}
