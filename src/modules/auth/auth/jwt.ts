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

export async function verifyJwt(token: string): Promise<AmalitJwtPayload> {
  const { payload } = await jwtVerify(token, getSecret(), {
    issuer: JWT_ACCEPTED_ISSUERS,
    audience: JWT_AUDIENCE,
    algorithms: JWT_ALGORITHMS,
  });
  return payload as unknown as AmalitJwtPayload;
}
