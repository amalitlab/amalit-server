/**
 * amalit-server#8230 (rename step 6, gate item 1 and 5; cor:aut:010:01): the session JWT's issuer is renamed from
 * `hadron-server` to `amalit-server`, and verification accepts BOTH for the 6-month window, so a token signed before the
 * deploy keeps its session. Any other issuer is refused, and the audience stays `hadron` (Vera's FIT).
 *
 * Tokens are signed here with jose and literal values, not with signJwt: a round trip reads the same constant on both
 * sides and cannot see a value change. Which issuer signJwt writes follows Holger's QXV (answer B): #8233 kept writing
 * `hadron-server` until every rollback target verified both; amalit-server#8240 flips it to `amalit-server` once the
 * production rollback floor carries #8233.
 */
import { describe, expect, it } from 'vitest';
import { SignJWT, decodeJwt } from 'jose';
import { signJwt, verifyJwt } from './jwt.js';

const PAYLOAD = { sub: 'user-8230', roles: [] as ('OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER')[] };

function tokenWith(issuer: string, audience = 'hadron'): Promise<string> {
  return new SignJWT(PAYLOAD)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
}

describe('the session JWT issuer: both names verify for the window', () => {
  it('verifies a token issued as amalit-server (the new name)', async () => {
    const claims = await verifyJwt(await tokenWith('amalit-server'));
    expect(claims.sub).toBe('user-8230');
    expect(claims.iss).toBe('amalit-server');
  });

  it('still verifies a token issued as hadron-server (signed before the rename)', async () => {
    const claims = await verifyJwt(await tokenWith('hadron-server'));
    expect(claims.sub).toBe('user-8230');
    expect(claims.iss).toBe('hadron-server');
  });

  it.each(['amalit', 'hadron', 'Amalit-Server', 'amalit-server ', 'example-server'])('refuses a token issued as %j', async (iss) => {
    await expect(verifyJwt(await tokenWith(iss))).rejects.toMatchObject({ code: 'ERR_JWT_CLAIM_VALIDATION_FAILED', claim: 'iss' });
  });

  it('refuses a token with no issuer', async () => {
    const token = await new SignJWT(PAYLOAD)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setAudience('hadron')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(process.env.JWT_SECRET!));
    await expect(verifyJwt(token)).rejects.toMatchObject({ code: 'ERR_JWT_CLAIM_VALIDATION_FAILED', claim: 'iss' });
  });

  it.each(['amalit-server', 'hadron-server'])('keeps the audience hadron: a token issued as %s with audience amalit is refused', async (iss) => {
    await expect(verifyJwt(await tokenWith(iss, 'amalit'))).rejects.toMatchObject({ claim: 'aud' });
  });

  it('signJwt writes the new issuer amalit-server and the audience hadron', async () => {
    const claims = decodeJwt(await signJwt(PAYLOAD));
    expect(claims.iss).toBe('amalit-server');
    expect(claims.aud).toBe('hadron');
  });

  // #8295: a token signJwt writes must verify, whichever issuer signing uses. If the signing issuer were not one that
  // verification accepts, every new session would fail at once; the pin reads the issuer from the token, never a literal.
  it('a token signJwt writes verifies, under whatever issuer it was signed with, and that issuer is one of the two', async () => {
    const token = await signJwt(PAYLOAD);
    const signedAs = decodeJwt(token).iss;
    const claims = await verifyJwt(token);
    expect(claims.iss).toBe(signedAs);
    expect(['amalit-server', 'hadron-server']).toContain(signedAs);
    expect(claims.sub).toBe(PAYLOAD.sub);
  });
});
