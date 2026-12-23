import type { Role } from '../../../generated/prisma/index.js';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';

export interface AmalitJwtPayload extends JWTPayload {
  /// Only verified first-party login callbacks set this; token issuance alone is not re-authentication.
  login?: { at: number; method: 'github' | 'google' | 'apple' | 'email' };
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
 * Which one is SIGNED follows Holger's QXV (https://hadronmemory.com/app/u/hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QXV):
 * until it is answered this keeps signing the former name, so an older image can still verify a token minted by this
 * one after a rollback (the gate's item 2). The audience stays `hadron` (spec FIT on #8230; a rename is its own decision).
 */
const JWT_ISSUER = 'amalit-server';
const JWT_FORMER_ISSUER = 'hadron-server';
const JWT_SIGNING_ISSUER = JWT_FORMER_ISSUER;
const JWT_ACCEPTED_ISSUERS = [JWT_ISSUER, JWT_FORMER_ISSUER];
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
