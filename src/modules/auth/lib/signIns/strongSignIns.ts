/**
 * amalit-server#9061 (hrn:node:hadronmemory.com:specs:cor:aut:030:01 "Strong sign-ins"): which of an account's provider
 * sign-ins are strong, and whether a sign-in is enough to change the account's sign-ins or approve a step on it.
 *
 * Strong: the sign-in the account was created with, and one added after a fresh strong sign-in (QAJX = as-email). The
 * how-added record decides. With no record, or 'unknown', only the provider `identity_provider` names is strong
 * (QAJV = creating); an empty, `EMAIL` or `APP` value names none. A sign-in that is not strong still signs in and is
 * still a way in; it confirms no more than an emailed link does.
 *
 * This is the ONE predicate for adding, removing and approving a merge (amalit-server#9068 imports it). The passkey
 * steps (amalit-server#9067) read an older value a merge may have filled in more strictly: see `connectedVia`.
 */
import type { Prisma, PrismaClient, User } from '../../../../generated/prisma/index.js';
import type { LoginMethod } from '../../auth/jwt.js';

/** The provider sign-ins an account can hold. */
export const SIGN_IN_PROVIDERS = ['apple', 'google', 'github'] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];

export type SignInColumns = Pick<User, 'id' | 'identityProvider' | 'appleId' | 'googleId' | 'githubId' | 'githubUsername'>;

/**
 * GitHub sign-in also finds an account by its username, so either column is a GitHub sign-in. `!= null` reads a
 * column that is `null` as not connected; a column that is missing is refused first ({@link assertFullRow}).
 */
const HAS: Record<SignInProvider, (u: Omit<SignInColumns, 'id' | 'identityProvider'>) => boolean> = {
  apple: (u) => u.appleId != null,
  google: (u) => u.googleId != null,
  github: (u) => u.githubId != null || u.githubUsername != null,
};

const PROVIDER_COLUMNS = ['appleId', 'googleId', 'githubId', 'githubUsername'] as const;
const COLUMNS = ['id', 'identityProvider', ...PROVIDER_COLUMNS] as const;

/**
 * amalit-server#9133 (BLIND F4 of #9095): every column must be present, null or not. Prisma answers a selected column as
 * `null`, never `undefined`, so `undefined` means the caller selected only some columns, and an absent column would read
 * as "not connected" and accept a weak approval for an account that holds a strong sign-in. The type refuses a partial
 * select at compile time; this refuses one that got past it (a cast, a spread) at run time, loudly.
 */
function assertFullRow(user: object, columns: readonly string[]): void {
  for (const column of columns) {
    if ((user as Record<string, unknown>)[column] === undefined) throw new Error(`SignInColumns: ${column} is missing; select every sign-in column.`);
  }
}

/** The provider sign-ins connected to the account now. */
export function connectedSignIns(user: Omit<SignInColumns, 'id' | 'identityProvider'>): SignInProvider[] {
  assertFullRow(user, PROVIDER_COLUMNS);
  return SIGN_IN_PROVIDERS.filter((p) => HAS[p](user));
}

/** The predicate for one sign-in, from its record. */
export function isStrongSignIn(addedVia: string | undefined, provider: SignInProvider, identityProvider: string | null): boolean {
  if (addedVia === undefined || addedVia === 'unknown') return identityProvider === provider.toUpperCase();
  return addedVia === 'signup' || addedVia === 'provider_fresh_sign_in';
}

/** The account's strong sign-ins, read as the account is now, in the caller's transaction where it holds the account. */
export async function strongSignIns(db: PrismaClient | Prisma.TransactionClient, user: SignInColumns): Promise<SignInProvider[]> {
  assertFullRow(user, COLUMNS);
  const records = await db.providerSignInRecord.findMany({ where: { userId: user.id }, select: { provider: true, addedVia: true } });
  return connectedSignIns(user).filter((p) =>
    isStrongSignIn(records.find((r) => r.provider === p)?.addedVia, p, user.identityProvider));
}

/**
 * Whether a sign-in by `method` is enough for a step on this account: with a strong sign-in on the account, only a
 * strong one; with none, an emailed link or any provider sign-in connected to it.
 */
export async function signInIsEnough(db: PrismaClient | Prisma.TransactionClient, user: SignInColumns, method: LoginMethod): Promise<boolean> {
  assertFullRow(user, COLUMNS);
  const strong = await strongSignIns(db, user);
  if (strong.length > 0) return method !== 'email' && strong.includes(method);
  return method === 'email' || connectedSignIns(user).includes(method);
}
