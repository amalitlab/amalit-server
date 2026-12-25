/**
 * #6405 (grants slice 1 of #6318; hrn:node:hadronmemory.com:specs:cor:acl:140:03 "the use-recording door", Proposed; Holger 2026-12-13, QFR A):
 * the ONE door by which an agent records that it is about to use a grant for an act the SERVER cannot see (`HARNESS_INSTRUCTION`).
 * The harness honours the grant; this door keeps the count. Slices 2 and 3 reuse it for their own actions.
 *
 * WHAT IT DOES, in the caller's transaction (the caller has taken the worker, membership and session locks first): lock the grant row
 * FOR UPDATE and judge it on the database clock AFTER the lock (readGrantForUpdate), answer the first refusal that applies, judge
 * that the SUPPLIED values are covered by the grant's signed terms (the shared check, cover.ts `valueCovers`), then spend one use
 * with its USE event (cover.ts `spendGrant`, carrying the caller, the session and the agent's own `detail`). Check and spend are ONE
 * step under one lock, so two racing calls on a one-use grant cannot both pass: one records, the other reads SPENT.
 *
 * WHAT IT PROVES. The record is the agent's own account, made before it acts. It is not proof that the act happened and not an execution
 * log; the server cannot see the act, and a grant never unlocks a server-enforced action (ruling 0183 point 8).
 *
 * WHO. A worker the grant REACHES (cor:acl:140:06): the worker itself, or, where the action's reach includes it, a worker of the role
 * agent that holds it. Anyone else, an issuer included, and a grant of another App, an unknown action or a person-held grant get the
 * SAME `GRANT_NOT_FOUND` as a grant that does not exist, so the door is no existence oracle. No refusal writes anything.
 *
 * ORDER OF ANSWERS (each after the one before): not found; `GRANT_NOT_RECORDABLE` (the action's level is not `HARNESS_INSTRUCTION`
 * or `RECORDED_ONLY`: only its own door spends a `SERVER` or `CREDENTIAL` grant); the grant's state (`GRANT_PENDING`, `GRANT_SPENT`,
 * `GRANT_EXPIRED`, `GRANT_REVOKED`, `GRANT_WITHDRAWN`, `GRANT_HOLDER_GONE`, `GRANT_SECRET_DELETED` (#8528), and `GRANT_NOT_STARTED` for a signed grant before its
 * start); the holder's reach now (not found when the role agent was uninstalled); `GRANT_NOT_COVERING` (a value outside the signed terms).
 */
import { Prisma } from '../../../../generated/prisma/index.js';
import { PLATFORM_ACTIONS } from './actions.js';
import { spendGrant, valueCovers } from './cover.js';
import { readGrantForUpdate } from './live.js';
import { grantReachesWorker } from './reach.js';
import { grantStateSql, type GrantState } from './state.js';

/** The detail's bound, the database's too (chk_grant_events_shape). */
export const GRANT_USE_DETAIL_MAX = 500;

export type GrantUseCode =
  | 'GRANT_NOT_FOUND' | 'GRANT_NOT_RECORDABLE' | 'GRANT_PENDING' | 'GRANT_SPENT' | 'GRANT_EXPIRED' | 'GRANT_REVOKED'
  | 'GRANT_WITHDRAWN' | 'GRANT_HOLDER_GONE' | 'GRANT_SECRET_DELETED' | 'GRANT_NOT_STARTED' | 'GRANT_NOT_COVERING' | 'BAD_USER_INPUT';

export const GRANT_USE_CODES = [
  'GRANT_NOT_FOUND', 'GRANT_NOT_RECORDABLE', 'GRANT_PENDING', 'GRANT_SPENT', 'GRANT_EXPIRED', 'GRANT_REVOKED',
  'GRANT_WITHDRAWN', 'GRANT_HOLDER_GONE', 'GRANT_SECRET_DELETED', 'GRANT_NOT_STARTED', 'GRANT_NOT_COVERING', 'BAD_USER_INPUT',
] as const satisfies readonly GrantUseCode[];

const MESSAGES: Record<GrantUseCode, string> = {
  GRANT_NOT_FOUND: 'Grant not found.',
  GRANT_NOT_RECORDABLE: 'This grant is spent by its own door; a use of it cannot be recorded here.',
  GRANT_PENDING: 'The grant has not been signed yet.',
  GRANT_SPENT: 'The grant has no uses left.',
  GRANT_EXPIRED: 'The grant has expired.',
  GRANT_REVOKED: 'The grant was revoked.',
  GRANT_WITHDRAWN: 'The grant was withdrawn.',
  GRANT_HOLDER_GONE: 'The grant ended because its holder is gone.',
  GRANT_SECRET_DELETED: 'The grant ended because the secret it names was deleted.',
  GRANT_NOT_STARTED: 'The grant is signed but its start time has not come.',
  GRANT_NOT_COVERING: 'The grant does not cover that act.',
  BAD_USER_INPUT: 'The values must name exactly the parameters of the grant\'s action, each as one string, and the detail must be 1 to 500 characters with no control, invisible or direction-changing character, except tab, line breaks, the zero-width joiner and non-joiner, and the text and emoji variation selectors.',
};

/** A refusal of the door. The text is fixed per code: it never carries an id, a value or the grant's terms. */
export class GrantUseRefusal extends Error {
  constructor(readonly code: GrantUseCode) {
    super(MESSAGES[code]);
    this.name = 'GrantUseRefusal';
  }
}

/**
 * What a `detail` may not hold, since a signer reads it (cor:acl:140:03, Proposed; #6471 security F4, #6484, Vera's ruling V104): the
 * controls but tab, LF and CR (a NUL cannot be stored), the line and paragraph separators, the interlinear annotation marks, and every
 * character Unicode calls default-ignorable: those render as nothing or change direction, and some can carry hidden text. Four of
 * them are admitted, {@link ADMITTED_INVISIBLE}, in any number: a note can so hide about 120 bytes from its reader, a risk V104 accepts.
 * A note of only U+2800 (blank braille) is accepted too (V104).
 */
// eslint-disable-next-line no-control-regex
const REFUSED_IN_DETAIL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\ufff9-\ufffb]|(?![\u200c\u200d\ufe0e\ufe0f])\p{Default_Ignorable_Code_Point}/u;
/** The zero-width non-joiner and joiner (Persian and Indic words, joined emoji) and the text and emoji variation selectors. Alone they show nothing. */
const ADMITTED_INVISIBLE = /\u200c|\u200d|\ufe0e|\ufe0f/g;

/** The caller's `detail` as the door accepts it: 1 to 500 characters (code points), not blank, nothing {@link REFUSED_IN_DETAIL} names, no lone surrogate. */
export function isValidUseDetail(detail: unknown): detail is string {
  if (typeof detail !== 'string' || detail.replace(ADMITTED_INVISIBLE, '').trim() === '' || [...detail].length > GRANT_USE_DETAIL_MAX) return false;
  if (REFUSED_IN_DETAIL.test(detail)) return false;
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(detail);
}

/** The supplied values as the door accepts them: a plain object whose every value is one string. */
export function isValidUseValues(values: unknown): values is Record<string, string> {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
  if (Object.getPrototypeOf(values) !== Object.prototype && Object.getPrototypeOf(values) !== null) return false;
  return Object.values(values).every((v) => typeof v === 'string');
}

export interface RecordedGrantUse {
  grantId: string;
  /** The uses the grant has now, this one included. */
  uses: number;
  /** What is left of the grant's own count, or null when it has none (a standing look). */
  usesRemaining: number | null;
  /** The grant's own expiry, or null. */
  expiresAt: Date | null;
}

export interface RecordUseArgs {
  /** The calling worker and its App (the caller gate has judged both). */
  reader: { appId: string; workerId: string };
  grantId: string;
  values: Record<string, string>;
  detail: string;
  /** The caller's open session, named in the USE event. */
  sessionId: string | null;
  /** Runs after the row lock and every judgement, immediately before the spend: a decision that depends on time (the session's hard expiry) is re-made here, since the grant row lock can wait past it (#6484). Throws to refuse. */
  beforeSpend?: (tx: Prisma.TransactionClient) => Promise<void>;
}

const STATE_CODE: Partial<Record<GrantState, GrantUseCode>> = {
  PENDING: 'GRANT_PENDING', SPENT: 'GRANT_SPENT', EXPIRED: 'GRANT_EXPIRED', REVOKED: 'GRANT_REVOKED', WITHDRAWN: 'GRANT_WITHDRAWN', HOLDER_GONE: 'GRANT_HOLDER_GONE', SECRET_DELETED: 'GRANT_SECRET_DELETED',
};

/** Record one use of `grantId` (see the module comment). Throws {@link GrantUseRefusal}; writes nothing on any refusal. */
export async function recordGrantUse(tx: Prisma.TransactionClient, a: RecordUseArgs): Promise<RecordedGrantUse> {
  if (!isValidUseDetail(a.detail) || !isValidUseValues(a.values)) throw new GrantUseRefusal('BAD_USER_INPUT');
  // Lock, THEN judge (readGrantForUpdate): the verdict below is on the locked row and the database clock.
  // The lock names the caller's App, so another App's grant is never locked, or waited for, by this caller (#6484).
  const locked = await readGrantForUpdate(tx, a.grantId, a.reader.appId);
  if (!locked || locked.row.appDeletedAt !== null || locked.row.appId !== a.reader.appId) throw new GrantUseRefusal('GRANT_NOT_FOUND');
  const [row] = await tx.$queryRaw<Array<{
    action: string; action_values: unknown; worker_id: string | null; agent_id: string | null; max_uses: number | null; expires_at: Date | null; state: GrantState;
  }>>(Prisma.sql`SELECT g.action, g.action_values, g.worker_id, g.agent_id, g.max_uses, g.expires_at, ${grantStateSql('g')} AS state FROM grants g WHERE g.id = ${a.grantId}`);
  const action = row ? PLATFORM_ACTIONS.find((x) => x.name === row.action) : undefined;
  if (!row || !action) throw new GrantUseRefusal('GRANT_NOT_FOUND');
  // WHO the grant is held by, as the action declares it (cor:acl:140:10, :06). Structural here, so a grant whose holder left is still the
  // caller's to be told so; the live reach is judged after the state, below.
  const reach = action.reach ?? 'WORKER';
  let held = row.worker_id === a.reader.workerId;
  if (!held && reach === 'WORKER_OR_ROLE_AGENT' && row.agent_id !== null) {
    const [w] = await tx.$queryRaw<Array<{ agent_id: string }>>`SELECT agent_id FROM workers WHERE id = ${a.reader.workerId} AND app_id = ${a.reader.appId} FOR SHARE`;
    held = w?.agent_id === row.agent_id;
  }
  if (reach === 'NO_WORKER' || !held) throw new GrantUseRefusal('GRANT_NOT_FOUND');
  if (action.enforcement !== 'HARNESS_INSTRUCTION' && action.enforcement !== 'RECORDED_ONLY') throw new GrantUseRefusal('GRANT_NOT_RECORDABLE');
  const stateCode = STATE_CODE[row.state];
  if (stateCode) throw new GrantUseRefusal(stateCode);
  if (!locked.live) throw new GrantUseRefusal('GRANT_NOT_STARTED');
  if (!(await grantReachesWorker(tx, a.grantId, a.reader.workerId))) throw new GrantUseRefusal('GRANT_NOT_FOUND');
  // The supplied values name EVERY declared parameter and nothing else; each is covered by the signed terms (the shared check).
  const names = action.parameters.map((p) => p.name);
  const given = Object.keys(a.values);
  if (given.length !== names.length || !names.every((n) => Object.prototype.hasOwnProperty.call(a.values, n))) throw new GrantUseRefusal('BAD_USER_INPUT');
  const stored = (row.action_values ?? {}) as Record<string, unknown>;
  if (!names.every((n) => valueCovers(action, n, stored[n], a.values[n]))) throw new GrantUseRefusal('GRANT_NOT_COVERING');
  await a.beforeSpend?.(tx);
  await spendGrant(tx, a.grantId, { appId: a.reader.appId, workerId: a.reader.workerId, sessionId: a.sessionId, detail: a.detail }, () => new GrantUseRefusal('GRANT_EXPIRED'));
  const [after] = await tx.$queryRaw<Array<{ use_count: number }>>`SELECT use_count FROM grants WHERE id = ${a.grantId}`;
  const uses = after?.use_count ?? 0;
  return { grantId: a.grantId, uses, usesRemaining: row.max_uses === null ? null : Math.max(0, row.max_uses - uses), expiresAt: row.expires_at };
}
