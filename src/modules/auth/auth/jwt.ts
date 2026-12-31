import type { Role } from '../../../generated/prisma/index.js';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';

/** The login methods a verified first-party login callback writes: the one set the claim's type and every gate that judges it read. */
export const LOGIN_METHODS = ['github', 'google', 'apple', 'email'] as const;
export type LoginMethod = (typeof LOGIN_METHODS)[number];
export const isLoginMethod = (value: unknown): value is LoginMethod => typeof value === 'string' && (LOGIN_METHODS as readonly string[]).includes(value);

export interface AmalitJwtPayload extends JWTPayload {
  /// Only verified first-party login callbacks set this; token issuance alone is not re-authentication.
  login?: { at: number; method: LoginMethod };
  sub: string;            // User.id (cuid)
  roles: Role[];
  githubUsername?: string; // GitHub username (GitHub users)
  githubId?: number;       // GitHub numeric ID (GitHub users)
  email?: string;          // email address (email users)
  /// #1897: SignIn.id of a factor-protected sign-in. Present => the row must be live (verifyAuthenticatedJwt).
  sid?: string;
  /// amalit-server#9637 (End access): the account's access number when this token was signed. One number, four spellings: "access number" in prose, `users.access_epoch` in the database, `accessEpoch` in the code and GraphQL, `ae` in this claim. A token
  /// whose number is lower than the account's is ended; one with none (signed before #9637, or by an older image) counts as 0.
  /// Every person's sign-in token carries it (pinned by 'every sign site carries `ae`' in src/composition/test/endUserAccess9637.test.ts); an impersonation token
  /// does not need it (its session row is judged on every request).
  ae?: number;
  /// Admin-impersonation claim (read-only support sessions). When present,
  /// `sub` is the TARGET user and `roles` MUST be `[]` (no platform-role
  /// inheritance). The claim only names the session — the ImpersonationSession
  /// row is the source of truth, re-validated on every request by
  /// `resolveJwt` (src/middleware/auth.ts), so an ended/expired session or a
  /// demoted admin kills the token immediately, mid-TTL.
  imp?: {
    sid: string; // ImpersonationSession.id
    act: string; // actor (admin) User.id
    org: string; // the single org scoping the session's reads
  };
}

/**
 * The issuer (cor:aut:010:01). amalit-server#8230 renamed it from `hadron-server` to `amalit-server`: verification accepts
 * BOTH for the 6-month window, so a token signed before the deploy keeps its session, and refuses any other issuer.
 * Signing writes the new name (since amalit-server#8240; under Holger's QXV, answer B, it kept the former name until
 * every rollback target verified both). Verification accepts both until amalit-server#8241 drops the former name when the
 * window ends. Do not roll back below the rollback floor recorded on amalit-server#8240 while tokens signed
 * `amalit-server` are live: an older image accepts only `hadron-server` and refuses them, so every such session is
 * signed out. The audience stays `hadron` (spec FIT on #8230).
 */
const JWT_NEW_ISSUER = 'amalit-server';
const JWT_FORMER_ISSUER = 'hadron-server';
const JWT_SIGNING_ISSUER = JWT_NEW_ISSUER;
const JWT_ACCEPTED_ISSUERS = [JWT_NEW_ISSUER, JWT_FORMER_ISSUER];
const JWT_AUDIENCE = 'hadron';
const JWT_EXPIRY = process.env.JWT_EXPIRY || '7d';
/// #421: signJwt only emits HS256; jose would accept any HS* on this key
/// unless the verifier pins one.
const JWT_ALGORITHMS = ['HS256'];

function getSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET env var is required');
  return new TextEncoder().encode(secret);
}

/**
 * Sign an Amalit JWT. `opts.expiresIn` (jose duration string or epoch seconds)
 * overrides the default `JWT_EXPIRY` — used by impersonation tokens, whose
 * lifetime is the (much shorter) session TTL rather than the login expiry.
 */
export async function signJwt(
  payload: Omit<AmalitJwtPayload, 'iss' | 'aud' | 'iat' | 'exp'>,
  opts?: { expiresIn?: string | number },
): Promise<string> {
  return new SignJWT(payload as unknown as Record<string, unknown>)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setIssuer(JWT_SIGNING_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setExpirationTime(opts?.expiresIn ?? JWT_EXPIRY)
    .sign(getSecret());
}

/** The access number a sign-in token carries: its `ae` claim, or 0 when it has none or a malformed one (#9637). */
export function accessEpochOf(payload: Pick<AmalitJwtPayload, 'ae'>): number {
  const ae = payload.ae;
  return typeof ae === 'number' && Number.isSafeInteger(ae) && ae >= 0 ? ae : 0;
}

/**
 * amalit-server#9637 (End access): was this sign-in token's access ended after it was signed? Judged against the account's
 * row that the caller already reads, so the check costs no query. A token with no number counts as 0, so it is ended once
 * the account's access was ended at least once.
 */
export function signInTokenEnded(payload: Pick<AmalitJwtPayload, 'ae'>, account: { accessEpoch: number }): boolean {
  return accessEpochOf(payload) < account.accessEpoch;
}

export async function verifyJwt(token: string): Promise<AmalitJwtPayload> {
  const { payload } = await jwtVerify(token, getSecret(), {
    issuer: JWT_ACCEPTED_ISSUERS,
    audience: JWT_AUDIENCE,
    algorithms: JWT_ALGORITHMS,
  });
  return payload as unknown as AmalitJwtPayload;
}
