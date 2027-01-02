/**
 * amalit-server#8935 (S10; D-2026-12-25-005, D-010): a platform admin suspends, or lifts the suspension of, a local user's identity at the
 * registry. The registry decides who may (`can_suspend`: a server without it gets `NOT_PERMITTED`), keeps one suspension per server (this
 * server lifts only its own), and tells every joined server, this one included.
 *
 * **One writer of the local flag** (Xan's gate on #8935, after Victor's FIT): this code never writes `users.registry_suspended_at`. After the
 * call it pulls the feed from the cursor, and S9's `applyChanges` writes the flag in the feed's order; if the pull fails, or takes longer than
 * `SUSPEND_PULL_WITHIN_MS` (amalit-server#10020), the registry's push does it. Writing the flag from the registry's answer instead would go
 * around that order. Say an `unsuspend` is answered `active`, and another server's suspension of the same identity is applied here before
 * this server clears the flag: the clear would wipe that suspension for good, since the cursor has already passed it.
 *
 * **The pull is not serialized against a push** (#10020): the push route takes no lock and neither does this pull around its requests, so a
 * push may apply changes while the pull is in flight. The order holds in `applyChanges`, which applies each change under a lock on the state
 * row and writes nothing for a change at or below the cursor: an older change the pull carries cannot undo a newer one a push applied.
 *
 * The request carries the identity id, in a POST body, and nothing else: no reason, no name, no user id. `suspend` and `unsuspend` are the only requests
 * that do. The id is in no log line and no row here: the action row names the actor and the local user, and is written before the call (outcome
 * `attempted`, then `applied`, `applied-unknown` when the registry applied the call but answered a word outside the three states, `failed` for a
 * refusal, or `unknown` when the registry could not be reached).
 */
import { RegistryClientError } from '@amalit/registry-client';
import { GraphQLError } from 'graphql';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { pullFeed } from './pullFeed.js';
import { callRegistry } from './registryClient.js';
import { within } from './within.js';

export type SuspendAction = 'suspend' | 'unsuspend';

/** An identity's state at the registry, as the API's enum `IdentitySuspensionState` spells it (amalit-server#10020 item 1, QAUF A). */
export type IdentitySuspensionState = 'SUSPENDED' | 'ACTIVE' | 'DELETED';

/**
 * The registry's words for an identity's state (cor:urn:010:06: active, suspended or deleted) and the enum value each becomes. The registry
 * client only checks for a non-empty string, so this table is the check.
 */
const STATE_OF_REGISTRY_WORD: ReadonlyMap<string, IdentitySuspensionState> = new Map([
  ['suspended', 'SUSPENDED'],
  ['active', 'ACTIVE'],
  ['deleted', 'DELETED'],
]);

export interface SuspensionAnswer {
  /** The identity's state at the registry after the call: SUSPENDED while any server's or the operator's suspension stands, ACTIVE when none does, DELETED for an identity the operator deleted. */
  state: IdentitySuspensionState;
}

/**
 * The longest the mutation waits for the pull after the registry accepted the change (amalit-server#10020). Choice (not in the plan): the
 * mutation has already answered its question by then (the registry's state), the pull only brings the flag here sooner; past the limit the
 * flag follows from the push or the next pull.
 */
export const SUSPEND_PULL_WITHIN_MS = 5_000;

/** The refusal of a change the registry applied but answered with a state word outside the three (amalit-server#10127). */
export const CHANGE_APPLIED_STATE_UNKNOWN = 'REGISTRY_CHANGE_APPLIED_UNKNOWN_STATE';
const refusal = (code: string, message: string) => new GraphQLError(message, { extensions: { code } });

/** This server has no registry: nothing is sent. The same code as the link fields (S7). */
const island = () => refusal('ISLAND', 'This server is not part of a registry, so an identity cannot be suspended from it.');

/** `pullWithinMs`: the bound on the pull after the change (`SUSPEND_PULL_WITHIN_MS` when not given). */
export interface SuspendOptions {
  pullWithinMs?: number;
}

async function change(db: PrismaClient, input: { actorUserId: string; targetUserId: string }, action: SuspendAction, opts: SuspendOptions): Promise<SuspensionAnswer> {
  if (!activeRegistryConfig()) throw island();
  // An admin who suspends themselves has no way back in (the signed-in session is refused at the next sign-in, and only this server or Amalit lifts it).
  if (action === 'suspend' && input.actorUserId === input.targetUserId) throw refusal('BAD_USER_INPUT', 'You cannot suspend your own identity.');
  // A suspension lifts for a user since deleted here too (the identity stays suspended at the registry until this server lifts it); only a suspend needs a live user.
  const target = await db.user.findFirst({ where: { id: input.targetUserId, ...(action === 'suspend' ? { deletedAt: null } : {}) }, select: { identityId: true } });
  if (!target) throw refusal('BAD_USER_INPUT', 'No such user.');
  const identityId = target.identityId;
  if (!identityId) throw refusal('NO_IDENTITY', 'This user has no identity at the registry, so there is nothing to suspend.');
  // The attempt is recorded before the call, so a change the registry applied is never unrecorded (a crash, or a lost answer); the outcome follows.
  const row = await db.registryAdminAction.create({ data: { actorUserId: input.actorUserId, action, targetUserId: input.targetUserId, detail: { outcome: 'attempted' } } });
  const outcome = (value: 'applied' | 'applied-unknown' | 'failed' | 'unknown') => db.registryAdminAction.update({ where: { id: row.id }, data: { detail: { outcome: value } } }).catch(() => { log.warn({ event: 'fed.suspend.outcome_not_recorded', action, outcome: value }); });
  let answer: { state: string };
  try {
    answer = await callRegistry((c) => (action === 'suspend' ? c.suspend(identityId) : c.unsuspend(identityId)), {
      keep: ['NOT_PERMITTED', 'IDENTITY_UNKNOWN', 'RATE_LIMITED'],
    });
  } catch (error) {
    // `failed` only for the registry's own refusal; an unreachable registry may have applied the change before the answer was lost.
    await outcome(error instanceof RegistryClientError ? 'failed' : 'unknown');
    if (!(error instanceof RegistryClientError)) throw error;
    if (error.code === 'NOT_PERMITTED') throw refusal('REGISTRY_NOT_PERMITTED', 'This server is not permitted to suspend identities at the registry.');
    if (error.code === 'RATE_LIMITED') throw refusal('REGISTRY_RATE_LIMITED', 'The registry limits how often a server may suspend identities. Try again later.');
    if (error.code === 'IDENTITY_UNKNOWN') {
      // This server's data and the registry's disagree about a local user's identity: for the admin to look at; nothing is cleared.
      log.error({ event: 'fed.suspend.identity_unknown', action });
      throw new Error('The registry does not know the identity of this user.');
    }
    throw error;
  }
  // A state word outside the spec's three (amalit-server#10020 item 1, Xan's ruling): the registry applied the call, so the record says applied,
  // with the answer unknown (`applied-unknown`): not rolled back, not dropped. The mutation then fails loudly, after the pull.
  const state = STATE_OF_REGISTRY_WORD.get(answer.state);
  await outcome(state ? 'applied' : 'applied-unknown');
  // The registry has the change; the flag here follows the feed, in its order. A failed or late pull is the push's to cover.
  await within(opts.pullWithinMs ?? SUSPEND_PULL_WITHIN_MS, (signal) => pullFeed(db, { signal })).catch((error: unknown) => log.warn({ event: 'fed.suspend.pull_failed', action, error: error instanceof Error ? error.name : 'unknown' }));
  if (!state) {
    // Loud, and without the word, which is the registry's to explain.
    log.error({ event: 'fed.suspend.state_unknown', action });
    // amalit-server#10127 (Xenophon's ruling on #10134): a refusal with a code of its own, so the text reaches the administrator (a plain Error is concealed by formatGraphQLError).
    throw refusal(CHANGE_APPLIED_STATE_UNKNOWN, 'The registry applied the change, but answered an identity state this server does not know. Read the identity\'s state before you repeat the request.');
  }
  return { state };
}

/** Suspends the local user's identity across the network. The target must be a live user with an identity id (`NO_IDENTITY` otherwise). */
export function suspendIdentityFromHere(db: PrismaClient, input: { actorUserId: string; targetUserId: string }, opts: SuspendOptions = {}): Promise<SuspensionAnswer> {
  return change(db, input, 'suspend', opts);
}

/** Lifts this server's own suspension of the identity. The identity stays suspended while another server's or the operator's stands. */
export function unsuspendIdentityFromHere(db: PrismaClient, input: { actorUserId: string; targetUserId: string }, opts: SuspendOptions = {}): Promise<SuspensionAnswer> {
  return change(db, input, 'unsuspend', opts);
}
