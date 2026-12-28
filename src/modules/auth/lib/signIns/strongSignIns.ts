/**
 * amalit-server#9068 (hrn:node:hadronmemory.com:specs:cor:aut:030:01 "Strong sign-ins"): which of an account's provider
 * sign-ins are strong, and whether a sign-in is enough to approve a step on that account (a merge, cor:api:010:02).
 *
 * Strong: the sign-in the account was created with, and one added after a fresh strong sign-in. Until the server
 * records how each sign-in was added (amalit-server#9061, S1), every sign-in is from before that record, and of those
 * only the one the account was created with is strong (QAJV = creating): the provider `identity_provider` names, while
 * it is still connected. An empty, `EMAIL` or `APP` value names no provider, so such an account has no strong sign-in.
 *
 * A merge may have filled `identity_provider` in (planUserMerge takes the source's when the target has none), and a merge
 * from before the record can't be told apart from the creating value. For a merge approval that unclear value counts as
 * strong (Xan, team chat #212209; Victor, #212212 and #212214, cor:aut:030:01 Proposed): counting it strong only takes
 * the emailed link away, since with no strong sign-in any provider on the account approves anyway. It does NOT count for
 * the passkey steps (amalit-server#9067), where it would be the permissive side; those steps use their own reading.
 *
 * This is the ONE predicate for adding, removing and approving a merge (#9068 gate, condition 1): S1 adds the record
 * half here and imports it; it is not written a second time. Before connecting a sign-in from settings is switched on,
 * it must read that record, or a provider removed and added again by an emailed link would still look like the
 * creating one.
 */
import type { Prisma, PrismaClient, User } from '../../../../generated/prisma/index.js';
import type { LoginMethod } from '../../auth/jwt.js';

/** The provider sign-ins an account can hold. */
export const SIGN_IN_PROVIDERS = ['apple', 'google', 'github'] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];

export type SignInColumns = Pick<User, 'identityProvider' | 'appleId' | 'googleId' | 'githubId' | 'githubUsername'>;

/**
 * GitHub sign-in also finds an account by its username, so either column is a GitHub sign-in. `!= null` reads a
 * column that is `null` as not connected; a column that is missing is refused first ({@link assertFullRow}).
 */
const HAS: Record<SignInProvider, (u: SignInColumns) => boolean> = {
  apple: (u) => u.appleId != null,
  google: (u) => u.googleId != null,
  github: (u) => u.githubId != null || u.githubUsername != null,
};

const COLUMNS = ['identityProvider', 'appleId', 'googleId', 'githubId', 'githubUsername'] as const;

/**
 * amalit-server#9133 (BLIND F4 of #9095): every column must be present, null or not. Prisma answers a selected column as
 * `null`, never `undefined`, so `undefined` means the caller selected only some columns, and an absent column would read
 * as "not connected" and accept a weak approval for an account that holds a strong sign-in. The type refuses a partial
 * select at compile time; this refuses one that got past it (a cast, a spread) at run time, loudly.
 */
function assertFullRow(user: SignInColumns): void {
  for (const column of COLUMNS) {
    if (user[column] === undefined) throw new Error(`SignInColumns: ${column} is missing; select every sign-in column.`);
  }
}

/** The provider sign-ins connected to the account now. */
export function connectedSignIns(user: SignInColumns): SignInProvider[] {
  assertFullRow(user);
  return SIGN_IN_PROVIDERS.filter((p) => HAS[p](user));
}

/**
 * The account's strong provider sign-ins, read as the account is now. Takes the caller's transaction where it holds
 * the account's row, so the record half (S1) reads under those locks.
 */
export async function strongSignIns(_db: PrismaClient | Prisma.TransactionClient, user: SignInColumns): Promise<SignInProvider[]> {
  assertFullRow(user);
  return connectedSignIns(user).filter((p) => user.identityProvider === p.toUpperCase());
}

/**
 * Whether a sign-in by `method` is enough for a step on this account (cor:aut:030:01, "Adding or removing a sign-in,
 * and approving a merge"): with a strong sign-in on the account, only a strong one; with none, an emailed link or any
 * provider sign-in connected to it. A passkey sign-in carries the method `email` and is no stronger than one.
 */
export async function signInIsEnough(db: PrismaClient | Prisma.TransactionClient, user: SignInColumns, method: LoginMethod): Promise<boolean> {
  assertFullRow(user);
  const strong = await strongSignIns(db, user);
  if (strong.length > 0) return method !== 'email' && strong.includes(method);
  return method === 'email' || connectedSignIns(user).includes(method);
}
