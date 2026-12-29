/**
 * amalit-server#8365 follow-up (QALP = A; cor:acl:140:09 "Version 2"): the one-time step that ends every open one-grant request
 * still pinned to a v1 payload tag, run once after the deploy that flips new requests to `amalit-grant-signature-v2`.
 * Dry run writes nothing; --apply ends only open one-grant v1 requests (both v1 tags), stale, or expired at its deadline when
 * the deadline has passed (the request guard's truth); v2, ended and selection rows are untouched; a second run ends nothing;
 * a v1 request created at or after the flip's deploy time refuses the whole run (an old image still creates v1).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { upsertPlatformActions } from '../../src/modules/platform/lib/grants/actions.js';
import { newSigningRequestId } from '../../src/modules/core/lib/signing/requests.js';
import {
  endOpenPreV2GrantSigningRequests, FlipTimeInFutureError, OldImageStillCreatesV1Error, PRE_V2_GRANT_SIGNATURE_PAYLOAD_VERSIONS,
} from '../../src/modules/platform/lib/signing/endPreV2GrantRequests.js';
import { main } from './end-pre-v2-grant-signing-requests-8365.js';

let userId: string; let appId: string;
let lines: string[] = [];
const io = (env: NodeJS.ProcessEnv = process.env) => ({ env, log: (l: string) => lines.push(l) });
const TERMS = 'a'.repeat(64);

async function grant(): Promise<string> {
  const id = generateId();
  await db.$executeRaw`INSERT INTO grants (id, app_id, user_id, action, action_values, reason, created_at, updated_at)
    VALUES (${id}, ${appId}, ${userId}, 'schedule.create', ${JSON.stringify({ entryNode: 'x' })}::jsonb, 'because',
            (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return id;
}

/** One request on its own pending grant, as the image pinning `tag` writes it; `lifetime` is a Postgres interval. */
async function request(tag: string, lifetime = '1 hour'): Promise<string> {
  const g = await grant();
  const id = newSigningRequestId();
  await db.$executeRawUnsafe(`WITH n AS (SELECT hadron_signing_now() AS t)
    INSERT INTO grant_signing_requests (id, grant_id, version, terms_hash, payload_version, requester_user_id, created_at, expires_at)
    SELECT $1, $2, 1, $3, $4, $5, n.t, n.t + $6::interval FROM n`, id, g, TERMS, tag, userId, lifetime);
  return id;
}
const state = async (id: string) => (await db.grantSigningRequest.findUniqueOrThrow({ where: { id } })).state;
/** A flip time after every row beforeEach makes and not after the database's now: no v1 request was created "since" it. */
let flipAfterRows: Date;
const afterEveryRow = () => flipAfterRows;
const inTheFuture = () => new Date(Date.now() + 60 * 60 * 1000);

let hadronV1: string; let amalitV1: string; let v2: string; let lapsedV1: string; let withdrawnV1: string;

beforeEach(async () => {
  await cleanDb(db); await upsertPlatformActions(db);
  lines = [];
  userId = (await db.user.create({ data: { email: `${generateId()}@g8365.test` } })).id;
  appId = (await db.app.create({ data: { name: 'G8365', ownerUserId: userId, urn: `${generateId().toLowerCase()}:g8365` } })).id;
  hadronV1 = await request('hadron-grant-signature-v1');
  amalitV1 = await request('amalit-grant-signature-v1');
  v2 = await request('amalit-grant-signature-v2');
  // Open in the table but past its deadline: the guard ends it expired at that deadline, never stale.
  lapsedV1 = await request('amalit-grant-signature-v1', '1 millisecond');
  withdrawnV1 = await request('amalit-grant-signature-v1');
  await db.$executeRaw`UPDATE grant_signing_requests SET state = 'withdrawn' WHERE id = ${withdrawnV1}`;
  await new Promise((r) => setTimeout(r, 20));
  flipAfterRows = new Date();
  await new Promise((r) => setTimeout(r, 5));
});

describe('endOpenPreV2GrantSigningRequests', () => {
  it('names exactly the two v1 one-grant tags', () => {
    expect([...PRE_V2_GRANT_SIGNATURE_PAYLOAD_VERSIONS].sort()).toEqual(['amalit-grant-signature-v1', 'hadron-grant-signature-v1']);
  });

  it('a dry run counts the open v1 requests and writes nothing', async () => {
    const before = await db.grantSigningRequest.findMany({ orderBy: { id: 'asc' } });
    expect(await endOpenPreV2GrantSigningRequests(db, { apply: false, flipDeployedAt: afterEveryRow() }))
      .toEqual({ applied: false, candidates: 3, stale: 0, expired: 0 });
    expect(await db.grantSigningRequest.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('apply ends every open v1 request stale (expired at its deadline when that has passed) and touches nothing else', async () => {
    expect(await endOpenPreV2GrantSigningRequests(db, { apply: true, flipDeployedAt: afterEveryRow() }))
      .toEqual({ applied: true, candidates: 3, stale: 2, expired: 1 });
    expect(await state(hadronV1)).toBe('stale');
    expect(await state(amalitV1)).toBe('stale');
    expect(await state(lapsedV1)).toBe('expired');
    expect(await state(v2)).toBe('open');
    expect(await state(withdrawnV1)).toBe('withdrawn');
    const ended = await db.grantSigningRequest.findUniqueOrThrow({ where: { id: amalitV1 } });
    expect(ended.endedAt).not.toBeNull();
  });

  it('a second run ends nothing', async () => {
    await endOpenPreV2GrantSigningRequests(db, { apply: true, flipDeployedAt: afterEveryRow() });
    expect(await endOpenPreV2GrantSigningRequests(db, { apply: true, flipDeployedAt: afterEveryRow() }))
      .toEqual({ applied: true, candidates: 0, stale: 0, expired: 0 });
  });

  it('#9282 BLIND P2-1: a flip time after the database\'s now refuses the run, dry or applied, and nothing is written', async () => {
    const before = await db.grantSigningRequest.findMany({ orderBy: { id: 'asc' } });
    await expect(endOpenPreV2GrantSigningRequests(db, { apply: true, flipDeployedAt: inTheFuture() })).rejects.toBeInstanceOf(FlipTimeInFutureError);
    await expect(endOpenPreV2GrantSigningRequests(db, { apply: false, flipDeployedAt: inTheFuture() })).rejects.toBeInstanceOf(FlipTimeInFutureError);
    expect(await db.grantSigningRequest.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });

  it('a v1 request created at or after the flip\'s deploy time refuses the run, dry or applied, and nothing is written', async () => {
    const flip = new Date(Date.now() - 60 * 60 * 1000); // every v1 request above was created after it
    const before = await db.grantSigningRequest.findMany({ orderBy: { id: 'asc' } });
    await expect(endOpenPreV2GrantSigningRequests(db, { apply: true, flipDeployedAt: flip })).rejects.toBeInstanceOf(OldImageStillCreatesV1Error);
    await expect(endOpenPreV2GrantSigningRequests(db, { apply: false, flipDeployedAt: flip })).rejects.toBeInstanceOf(OldImageStillCreatesV1Error);
    expect(await db.grantSigningRequest.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  });
});

describe('the script', () => {
  const at = () => afterEveryRow().toISOString();

  it('without --apply it is a dry run that prints counts only', async () => {
    expect(await main(['--flip-deployed-at', at()], io())).toBe(0);
    expect(lines).toEqual(['db.grant_signing_v1_end dry_run candidates=3 (pass --apply to end them)']);
    expect(await state(amalitV1)).toBe('open');
  });

  it('--apply ends them and prints counts only', async () => {
    expect(await main(['--flip-deployed-at', at(), '--apply'], io())).toBe(0);
    expect(lines).toEqual(['db.grant_signing_v1_end ok candidates=3 stale=2 expired=1']);
    expect(await state(amalitV1)).toBe('stale');
  });

  it('refuses when an old image still creates v1 (exit 1, nothing written)', async () => {
    expect(await main(['--flip-deployed-at', new Date(Date.now() - 60 * 60 * 1000).toISOString(), '--apply'], io())).toBe(1);
    expect(lines[0]).toMatch(/^db\.grant_signing_v1_end\.refused: /);
    expect(await state(amalitV1)).toBe('open');
  });

  it('#9282 BLIND P2-1: refuses a future --flip-deployed-at (exit 1, nothing written)', async () => {
    expect(await main(['--flip-deployed-at', inTheFuture().toISOString(), '--apply'], io())).toBe(1);
    expect(lines[0]).toMatch(/^db\.grant_signing_v1_end\.refused: flip_deployed_at_in_future; /);
    expect(await state(amalitV1)).toBe('open');
  });

  it('usage errors exit 2: no time, a bad time, an unknown flag, no DATABASE_URL', async () => {
    expect(await main([], io())).toBe(2);
    expect(await main(['--flip-deployed-at', 'yesterday'], io())).toBe(2);
    expect(await main(['--flip-deployed-at', at(), '--force'], io())).toBe(2);
    expect(await main(['--flip-deployed-at', at()], io({}))).toBe(2);
    expect(await state(amalitV1)).toBe('open');
  });
});
