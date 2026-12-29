/**
 * amalit-server#8365 follow-up (QALP = A; hrn:node:hadronmemory.com:specs:cor:acl:140:09 "Version 2"): end every open one-grant
 * signing request still pinned to a v1 payload tag, once, AFTER the deploy that flips new requests to `amalit-grant-signature-v2`
 * has finished (no image left that creates v1). The requesters ask again; recorded v1 signatures keep verifying.
 *
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/end-pre-v2-grant-signing-requests-8365.ts --flip-deployed-at <ISO time>           # dry run
 *   DATABASE_URL=<owner url> pnpm tsx scripts/db/end-pre-v2-grant-signing-requests-8365.ts --flip-deployed-at <ISO time> --apply
 *
 * `--flip-deployed-at` is the time the flip's deploy finished (its last old pod stopped). A one-grant v1 request created at or
 * after it means an old image was still creating them: the run refuses and writes nothing. A time after the database's now is
 * refused too (it would make that check match nothing). Run as the OWNER under a register
 * grant, never on the strength of this file or the PR that adds it (AGENTS.md, "Production database"). Without `--apply` it
 * counts and writes nothing. With it, one transaction ends them (`endOpenPreV2GrantSigningRequests`); a second run ends nothing.
 * Output is counts only, never an id.
 *
 * Exit codes: 0 ok (dry run or applied), 1 refused (v1 still being created, or a future flip time) or failed, nothing written; 2 usage.
 */
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import {
  endOpenPreV2GrantSigningRequests, FlipTimeInFutureError, OldImageStillCreatesV1Error,
} from '../../src/modules/platform/lib/signing/endPreV2GrantRequests.js';

const TAG = 'db.grant_signing_v1_end';
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

export interface EndPreV2ToolIo {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

export async function main(argv: readonly string[], io: EndPreV2ToolIo): Promise<number> {
  const apply = argv.length === 3 && argv[2] === '--apply';
  const at = argv[1] ?? '';
  if ((argv.length !== 2 && !apply) || argv[0] !== '--flip-deployed-at' || !ISO_UTC.test(at) || Number.isNaN(Date.parse(at))) {
    io.log(`${TAG}.usage: --flip-deployed-at <ISO 8601 UTC time, e.g. 2026-12-30T01:00:00Z> [--apply]`);
    return 2;
  }
  if (!io.env.DATABASE_URL) {
    io.log(`${TAG}.database_url_missing`);
    return 2;
  }
  const db = new PrismaClient({ datasourceUrl: io.env.DATABASE_URL });
  try {
    const r = await endOpenPreV2GrantSigningRequests(db, { apply, flipDeployedAt: new Date(at) });
    io.log(r.applied
      ? `${TAG} ok candidates=${r.candidates} stale=${r.stale} expired=${r.expired}`
      : `${TAG} dry_run candidates=${r.candidates} (pass --apply to end them)`);
    return 0;
  } catch (e) {
    io.log(e instanceof OldImageStillCreatesV1Error
      ? `${TAG}.refused: created_since_flip=${e.createdSinceFlip}; an image that creates v1 requests was still running after --flip-deployed-at; nothing was written`
      : e instanceof FlipTimeInFutureError
        ? `${TAG}.refused: flip_deployed_at_in_future; --flip-deployed-at is after the database's now (check the year and the Z); nothing was written`
        : `${TAG}.failed: ${e instanceof Error ? e.name : 'unknown'}; nothing was written`);
    return 1;
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main(process.argv.slice(2), { env: process.env, log: (line) => console.error(line) });
}
