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
import { isClient, requireClient, requireTransaction } from '../../shared/integrations/db/dbClient.js';
import { isRequestContext, requireRequestContext, type ContextBase } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { ensurePeriodGrant } from '../../modules/billing/lib/metering/periodGrant.js';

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
    // @ts-expect-error ... no $on (#7856 item 3)
    txCtx.db.$on('query', () => undefined);
    // @ts-expect-error ensurePeriodGrant takes a full client: its write must never run in a transaction (#7856 item 4, cor:dmo:170:12)
    await ensurePeriodGrant(txCtx.db, { userId: 'u' }, new Date());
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

  it('requireClient throws for a transaction client and returns a full client as it is', async () => {
    expect(requireClient(db)).toBe(db);
    await db.$transaction(async (tx) => {
      expect(() => requireClient(tx)).toThrow();
    });
  });
});

describe('#7856 the guards that tell a request from a transaction', () => {
  const fake = (withTransaction: boolean) => (withTransaction ? { $transaction: () => undefined } : {}) as never;

  it('isClient and isRequestContext read the $transaction function, not the key', () => {
    expect(isClient(fake(true))).toBe(true);
    expect(isClient(fake(false))).toBe(false);
    expect(isClient({ $transaction: 1 } as never)).toBe(false);
    expect(isRequestContext({ db: fake(true), workerCredential: null } as ContextBase)).toBe(true);
    expect(isRequestContext({ db: fake(false), workerCredential: null } as ContextBase)).toBe(false);
  });

  it('requireRequestContext throws for a transaction context and returns a request context as it is', async () => {
    const request = { db, userId: 'u' } as unknown as ContextBase;
    expect(requireRequestContext(request)).toBe(request);
    await db.$transaction(async (tx) => {
      expect(() => requireRequestContext(withoutRequestCaches(request as AuthRequest, tx))).toThrow(/request context is required/);
    });
  });

  it('requireTransaction returns a transaction client as it is and refuses a full client', async () => {
    expect(() => requireTransaction(db)).toThrow(/transaction client is required/);
    await db.$transaction(async (tx) => {
      expect(requireTransaction(tx)).toBe(tx);
    });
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
  it('only the extended client definition in db/client.ts casts to PrismaClient (a cast split over two lines counts too)', () => {
    // Test doubles under a `test/` folder (a plain object posing as a client) are not production code.
    const casts = sources().flatMap(([p, text]) => (!/\/test\//.test(p) && /\bas\s+(unknown\s+as\s+)?PrismaClient\b/.test(text) ? [p.replace(/^.*\/src\//, 'src/')] : []));
    expect(casts).toEqual(['src/shared/integrations/db/client.ts']);
  });

  it('no transaction context is hidden behind a cast to Context (#7856 item 2): `txCtx as Context` and `liveTxContext(..) as Context` are gone', () => {
    const hidden = /\btxCtx\s+as\s+(?:unknown\s+as\s+)?Context\b|liveTxContext\([^)]*\)\s*\)?\s*as\s+(?:unknown\s+as\s+)?Context\b/;
    const sites = sources().flatMap(([p, text]) => (!/\/test\//.test(p) && hidden.test(text) ? [p.replace(/^.*\/src\//, 'src/')] : []));
    expect(sites).toEqual([]);
  });

  it('a rebuilt transaction context `{ ...ctx, db: tx } as Context` may only fall in number: these files still hold one, no new file may (#7856 item 2)', () => {
    const rebuilt = /db:\s*(?:tx|lockedTx)\s*(?:,[^}]*)?\}\s*\)?\s*as\s+(?:unknown\s+as\s+)?Context\b/;
    const known = [
      'src/modules/core/controller/operations/assetMemoryWriteGate.ts',
      'src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts',
      'src/modules/core/lib/signing/requestCeremony.ts',
      'src/modules/core/lib/signing/requests.ts',
      'src/modules/platform/api/graphql/schema/resolvers.secret.ts',
      'src/modules/platform/api/graphql/schema/resolvers.teamChat.ts',
      'src/modules/platform/lib/secrets/changeRequests.ts',
      'src/modules/platform/lib/secrets/readClientReveal.ts',
      'src/modules/platform/lib/signing/grantCeremony.ts',
      'src/modules/platform/lib/workerSessionCredential.ts',
      'src/modules/proj/api/graphql/schema/resolvers.taskWarnings.ts',
      'src/modules/team/api/graphql/schema/resolvers.accountLogin.ts',
      'src/modules/team/api/graphql/schema/resolvers.ticker.ts',
      'src/modules/team/lib/tickers/tickActions.ts',
    ];
    const sites = sources().flatMap(([p, text]) => (!/\/test\//.test(p) && rebuilt.test(text) ? [p.replace(/^.*\/src\//, 'src/')] : []));
    expect(sites.filter((f) => !known.includes(f))).toEqual([]);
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
