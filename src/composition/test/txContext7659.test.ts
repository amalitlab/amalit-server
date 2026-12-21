/**
 * #7659 (option b of #6203, Holger's QSQ): a transaction context has its own type, `TxContext`, whose `db` is a
 * `Prisma.TransactionClient`. Before, `withoutRequestCaches(ctx, tx)` and the four functions that hand its result out
 * returned a context whose `db` was typed `PrismaClient`, so `txCtx.db.$transaction(...)` type-checked and does not
 * exist at run time.
 *
 * The first block is checked by `tsc`, not by vitest: each `@ts-expect-error` is an error ("unused directive") on
 * `main`, where the call type-checks, and holds with the change. The second block pins the run-time shape of the
 * context, and the third the two places a transaction context used to be built by a cast.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { withoutRequestCaches, type AuthRequest, type TxContext } from '../../modules/auth/lib/auth/authRequest.js';
import {
  liveReadSnapshotContext,
  liveTxContext,
  withAuthorizedMemoryTx,
  withAuthorizedTx,
} from '../../modules/auth/api/graphql/schema/authorizedTx.js';
import { isClient } from '../../shared/integrations/db/dbClient.js';

/** Compile-time pins. Never called: vitest does not typecheck, `pnpm tsc --noEmit` does. */
export async function compileTimePins(ctx: AuthRequest, tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]): Promise<void> {
  await withAuthorizedTx(ctx, [], async (txCtx) => {
    // @ts-expect-error a transaction context's db has no $transaction (#7659)
    await txCtx.db.$transaction(async () => undefined);
    // @ts-expect-error ... no $connect
    await txCtx.db.$connect();
    // @ts-expect-error ... no $disconnect
    await txCtx.db.$disconnect();
    // @ts-expect-error ... no $extends
    txCtx.db.$extends({});
  }, async () => undefined);
  await withAuthorizedMemoryTx(ctx, 'm', [], async (txCtx) => {
    // @ts-expect-error the memory variant hands out a TxContext too
    await txCtx.db.$transaction(async () => undefined);
  }, async () => undefined);
  // @ts-expect-error liveTxContext
  (await liveTxContext(ctx, tx)).db.$transaction(async () => undefined);
  // @ts-expect-error liveReadSnapshotContext
  (await liveReadSnapshotContext(ctx, tx)).db.$transaction(async () => undefined);
  // @ts-expect-error withoutRequestCaches with a transaction client
  withoutRequestCaches(ctx, tx).db.$transaction(async () => undefined);
  // The request context keeps its full client: no directive here, so a regression to a union is an error too.
  await ctx.db.$transaction(async () => undefined);
  // A TxContext is not a request context.
  // @ts-expect-error TxContext is not an AuthRequest
  const asRequest: AuthRequest = {} as TxContext<AuthRequest>;
  void asRequest;
}

describe('#7659 the transaction context at run time', () => {
  it('binds db to the transaction client and carries no request memo', async () => {
    const memo = new Map();
    const ctx = { db, userId: 'u', membershipReadsCache: memo, someOtherCache: new Map() } as unknown as AuthRequest;
    await db.$transaction(async (tx) => {
      const txCtx = withoutRequestCaches(ctx, tx);
      expect(txCtx.db).toBe(tx);
      expect(Object.keys(txCtx).some((k) => k.endsWith('Cache'))).toBe(false);
      expect(isClient(txCtx.db)).toBe(false);
    });
    expect(isClient(db)).toBe(true);
  });
});

/** Every non-test source file under src/, as [path, text]. */
function sources(dir = join(__dirname, '..', '..')): Array<[string, string]> {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'generated' ? [] : sources(p);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [[p, readFileSync(p, 'utf8')] as [string, string]] : [];
  });
}

describe('#7659 no cast hides a transaction as a PrismaClient', () => {
  /**
   * #7659 ratchet. These casts predate the change (the no-op `ctx.db as PrismaClient` ones were removed here; 35 remain
   * ); each hides a transaction client or a widened `DbClient` as a `PrismaClient`. The type now refuses a NEW one
   * only if this count refuses it: a file may not gain a cast, and a file not listed may have none. Remove a cast, then
   * lower its number here. `src/shared/integrations/db/client.ts` (the extended client's own definition) is allowed.
   */
  const KNOWN_CASTS: Record<string, number> = {
    'src/modules/billing/lib/metering/costCorrections.ts': 1,
    'src/modules/billing/lib/metering/index.ts': 1,
    'src/modules/billing/lib/metering/periodGrant.ts': 2,
    'src/modules/core/controller/operations/erasePersonMemories.ts': 1,
    'src/modules/core/controller/operations/restoreAsset.ts': 1,
    'src/modules/core/controller/operations/softDeleteAsset.ts': 1,
    'src/modules/core/jobs/backfillSystemMemoryEmbeddings.ts': 1,
    'src/modules/core/lib/taskUsed.ts': 1,
    'src/modules/platform/api/graphql/schema/installMemory.ts': 2,
    'src/modules/platform/api/graphql/schema/resolvers.mutation.app.ts': 1,
    'src/modules/platform/api/webfetchEvents.ts': 1,
    'src/modules/platform/controller/operations/ensureAppMember.ts': 1,
    'src/modules/platform/integrations/mailboxConnect.ts': 1,
    'src/modules/platform/jobs/appRuns.ts': 1,
    'src/modules/platform/lib/agentListsTask.ts': 1,
    'src/modules/platform/lib/auth/installMemory.ts': 1,
    'src/modules/platform/lib/bootPromptPointer.ts': 6,
    'src/modules/platform/lib/channelReadState.ts': 1,
    'src/modules/platform/lib/chatHomeAgent.ts': 1,
    'src/modules/platform/lib/resumeClaims.ts': 2,
    'src/modules/platform/lib/runner/runAuthoring.ts': 1,
    'src/modules/proj/api/graphql/schema/resolvers.agentTask.ts': 1,
    'src/modules/proj/lib/agentTasks/leadCadence.ts': 1,
    'src/modules/proj/mcp/taskReadGate.ts': 1,
    'src/modules/team/lib/agentTasks/hostDelivery.ts': 1,
    'src/modules/team/lib/agentTasks/sweepRuns.ts': 1,
    'src/modules/team/lib/contextReset/contextReset.ts': 1,
  };
  it('no file gains an `as PrismaClient` cast; only the baseline above remains (counts may only fall)', () => {
    const seen: Record<string, number> = {};
    for (const [p, text] of sources()) {
      const rel = p.replace(/^.*\/src\//, 'src/');
      if (rel === 'src/shared/integrations/db/client.ts' || /\/test\//.test(rel)) continue;
      const n = text.split('\n').filter((line) => /\bas (unknown as )?PrismaClient\b/.test(line)).length;
      if (n) seen[rel] = n;
    }
    expect(seen).toEqual(KNOWN_CASTS);
  });

  it('the monitor acknowledgement builds its transaction context with withoutRequestCaches (the advanceChannelReadState site)', () => {
    const text = readFileSync(join(__dirname, '..', 'mcp', 'server.ts'), 'utf8');
    const at = text.indexOf('readStateMutations.advanceChannelReadState(');
    expect(at).toBeGreaterThan(0);
    const around = text.slice(at - 600, at);
    expect(around).toContain('withoutRequestCaches(ctx, tx)');
    expect(around).not.toContain('...ctx');
  });
});
