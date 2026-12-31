/**
 * Test helper: the context `/graphql` builds for a person signed in to the portal (hadron-internal#29).
 *
 * `portalPersonCtx` signs a real sign-in JWT carrying the login evidence a verified login callback writes
 * (`verifiedLoginEvidence`: `{ at, method }` by the database clock), resolves it through the credential step, and adds
 * `portalHumanUserId` exactly as the Apollo context builder does (`portalHumanUserId(auth)`, graphqlEndpoint.ts).
 * `portalPersonFields` is the same shape without a token, for a test that builds its context by hand.
 */
import type { Request } from 'express';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { signJwt, type AmalitJwtPayload } from '../auth/jwt.js';
import { portalHumanUserId, type AuthContext } from '../middleware/auth.js';
import { credentialContextOf } from './credentialContext.js';

type LoginMethod = NonNullable<AmalitJwtPayload['login']>['method'];
export interface PortalSignIn { ageMs?: number; method?: LoginMethod; login?: false }

/** A sign-in one minute old by default: well inside the ten minutes. */
const DEFAULT_AGE_MS = 60_000;

export function bearerRequest(token: string): Request {
  return { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
}

/** The fields a portal sign-in adds to a hand-built context: the sign-in credential, the portal person, the login. */
export function portalPersonFields(userId: string, signIn: PortalSignIn = {}) {
  return {
    signInCredential: true as const,
    portalHumanUserId: userId,
    ...(signIn.login === false ? {} : { login: { at: Date.now() - (signIn.ageMs ?? DEFAULT_AGE_MS), method: signIn.method ?? 'github' } }),
  };
}

/** The context of a real sign-in JWT for `userId`, as `/graphql` resolves it. `login: false` signs one with no login evidence. */
export async function portalPersonCtx(db: PrismaClient, userId: string, signIn: PortalSignIn = {}): Promise<AuthContext & { db: PrismaClient; portalHumanUserId?: string }> {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { roles: true, email: true, accessEpoch: true } });
  const [{ now }] = await db.$queryRaw<{ now: Date }[]>`SELECT (clock_timestamp() AT TIME ZONE 'UTC') AS now`;
  const login = signIn.login === false ? {} : { login: { at: now.getTime() - (signIn.ageMs ?? DEFAULT_AGE_MS), method: signIn.method ?? 'github' } };
  const jwt = await signJwt({ sub: userId, ae: user.accessEpoch, roles: user.roles, ...(user.email ? { email: user.email } : {}), ...login });
  const auth = await credentialContextOf(bearerRequest(jwt), db);
  const portalHuman = portalHumanUserId(auth);
  return { db, ...auth, ...(portalHuman ? { portalHumanUserId: portalHuman } : {}) };
}
