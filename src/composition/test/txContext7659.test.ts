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
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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
import type { OwnerRef } from '../../modules/auth/lib/owner.js';
import { admitOnHolderRight } from '../../modules/platform/api/graphql/schema/appAccessGate.js';
import { finalAutomationGrantAdmission } from '../../modules/platform/api/graphql/schema/automationGrantInstruction.js';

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
    // #8360 item 1: owner and date are built valid and typed on their own, and a control call with a full client carries no directive,
    // so the one directive below can only be satisfied by the `db` argument: a wrong owner or date shape is an error elsewhere.
    const owner: OwnerRef = { userId: 'u' };
    const now: Date = new Date();
    await ensurePeriodGrant(ctx.db, owner, now);
    // @ts-expect-error ensurePeriodGrant takes a full client: its write must never run in a transaction (#7856 item 4, cor:dmo:170:12)
    await ensurePeriodGrant(txCtx.db, owner, now);
    // The parameter itself: a full client is assignable to it, a transaction client is not.
    const fullClient: Parameters<typeof ensurePeriodGrant>[0] = ctx.db;
    void fullClient;
    // @ts-expect-error a transaction client is not an ensurePeriodGrant client
    const txClient: Parameters<typeof ensurePeriodGrant>[0] = txCtx.db;
    void txClient;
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

describe('#8360 item 3: the two requireTransaction call sites refuse a full-client context', () => {
  const app = { id: 'app-1' } as never;
  const refusal = /transaction client is required/;

  it('admitOnHolderRight throws for a context whose db is the full client, before it asks anything', async () => {
    const holderRight = vi.fn(() => true);
    const full = { db, userId: 'u', sessionId: 's' } as unknown as ContextBase;
    await expect(admitOnHolderRight(full, app, { kind: 'user', userId: 'u' } as never, { claim: null } as never, holderRight)).rejects.toThrow(refusal);
    expect(holderRight).not.toHaveBeenCalled();
  });

  it('finalAutomationGrantAdmission throws for a full-client context when the admission is an instructed worker', async () => {
    const full = { db, userId: 'u', sessionId: 's' } as unknown as ContextBase;
    const expected = { kind: 'instructed-worker', userId: 'u', workerId: 'w' } as never;
    await expect(finalAutomationGrantAdmission(full, app, null, async () => true, expected)).rejects.toThrow(refusal);
  });

  it('control: the same instructed-worker call on a transaction context is not refused for its client', async () => {
    await db.$transaction(async (tx) => {
      const txCtx = { db: tx, userId: 'u', sessionId: null } as unknown as ContextBase;
      const expected = { kind: 'instructed-worker', userId: 'u', workerId: 'w' } as never;
      // It may refuse for another reason (no such app); only the client guard is under test here.
      // Capture the outcome, so the assertion below runs whether the call throws or resolves.
      const outcome = await finalAutomationGrantAdmission(txCtx, app, null, async () => true, expected).then(
        () => ({ threw: false as const }),
        (e: Error) => ({ threw: true as const, message: e.message }),
      );
      // One unconditional assertion: a resolved call carries no message, so only a throw can be the guard's refusal.
      expect(outcome.threw ? outcome.message : '').not.toMatch(refusal);
    });
  });
});

const SRC_ROOT = join(__dirname, '..', '..');

/**
 * Every non-test source file under a `src/` directory, as [path relative to that directory's parent, text], so
 * `src/modules/…`. The paths are relative on purpose (#7856 item 8): the `test/` exemption below reads them, and an
 * absolute path would exempt every file of a checkout that sits under a folder named `test`.
 */
function sources(srcRoot = SRC_ROOT, dir = srcRoot): Array<[string, string]> {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === 'generated' ? [] : sources(srcRoot, p);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name)
      ? [[join('src', relative(srcRoot, p)).split(sep).join('/'), readFileSync(p, 'utf8')] as [string, string]]
      : [];
  });
}

/** The production files: `sources` minus the test doubles under a `test/` folder (a plain object posing as a client). The folder is looked for in the path relative to src/ (#7856 item 8). */
function productionSources(srcRoot = SRC_ROOT): Array<[string, string]> {
  return sources(srcRoot).filter(([relativePath]) => !/\/test\//.test(relativePath));
}

const CAST_TO_PRISMA_CLIENT = /\bas\s+(unknown\s+as\s+)?PrismaClient\b/;

/** Files that still hold a rebuilt context, and the most sites each may hold (see the test below). Filled from the repository at the time of #8360. Lower a number when a site goes; delete the entry when the last one goes. */
const KNOWN_REBUILT: Record<string, number> = {
  'src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts': 3,
  'src/modules/core/controller/operations/assetMemoryWriteGate.ts': 1,
  'src/modules/core/lib/signing/requestCeremony.ts': 2,
  'src/modules/core/lib/signing/requests.ts': 1,
  'src/modules/platform/api/graphql/schema/resolvers.secret.ts': 3,
  'src/modules/platform/api/graphql/schema/resolvers.teamChat.ts': 1,
  'src/modules/platform/lib/secrets/changeRequests.ts': 1,
  'src/modules/platform/lib/secrets/readClientReveal.ts': 2,
  'src/modules/platform/lib/signing/grantCeremony.ts': 1,
  'src/modules/platform/lib/workerSessionCredential.ts': 1,
  'src/modules/proj/api/graphql/schema/resolvers.taskWarnings.ts': 2,
  'src/modules/team/api/graphql/schema/resolvers.accountLogin.ts': 1,
  'src/modules/team/api/graphql/schema/resolvers.ticker.ts': 1,
  'src/modules/team/lib/tickers/tickActions.ts': 1,
};

describe('#7659 no cast hides a transaction as a PrismaClient', () => {
  it('only the extended client definition in db/client.ts casts to PrismaClient (a cast split over two lines counts too)', () => {
    const casts = productionSources().flatMap(([p, text]) => (CAST_TO_PRISMA_CLIENT.test(text) ? [p] : []));
    expect(casts).toEqual(['src/shared/integrations/db/client.ts']);
  });

  it('the `test/` exemption reads the path relative to src/: a checkout under a folder named test exempts nothing (#7856 item 8)', () => {
    const base = mkdtempSync(join(tmpdir(), 'pin7856-'));
    try {
      // The checkout itself sits under a folder named `test`; src/ holds one production file and one real test double.
      const srcRoot = join(base, 'test', 'checkout', 'src');
      mkdirSync(join(srcRoot, 'modules', 'x', 'test'), { recursive: true });
      writeFileSync(join(srcRoot, 'modules', 'x', 'prod.ts'), 'export const c = db as PrismaClient;\n');
      writeFileSync(join(srcRoot, 'modules', 'x', 'test', 'double.ts'), 'export const d = db as PrismaClient;\n');
      expect(sources(srcRoot).map(([p]) => p).sort()).toEqual(['src/modules/x/prod.ts', 'src/modules/x/test/double.ts']);
      const flagged = productionSources(srcRoot).flatMap(([p, text]) => (CAST_TO_PRISMA_CLIENT.test(text) ? [p] : []));
      expect(flagged).toEqual(['src/modules/x/prod.ts']);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('no transaction context is hidden behind a cast to Context (#7856 item 2): `txCtx as Context` and `liveTxContext(..) as Context` are gone', () => {
    const hidden = /\btxCtx\s+as\s+(?:unknown\s+as\s+)?Context\b|liveTxContext\([^)]*\)\s*\)?\s*as\s+(?:unknown\s+as\s+)?Context\b/;
    const sites = productionSources().flatMap(([p, text]) => (hidden.test(text) ? [p] : []));
    expect(sites).toEqual([]);
  });

  it('a rebuilt transaction context `{ ...ctx, db: tx } as Context` may only fall: per file its count never rises, no new file holds one, and no entry is stale (#7856 item 2, #8360 item 2)', () => {
    // A best-effort regex (a nested paren or another variable name than tx/lockedTx escapes it); `no-restricted-syntax` would be firmer.
    const rebuilt = /db:\s*(?:tx|lockedTx)\s*(?:,[^}]*)?\}\s*\)?\s*as\s+(?:unknown\s+as\s+)?Context\b/g;
    const found: Record<string, number> = {};
    for (const [p, text] of productionSources()) {
      const n = text.match(rebuilt)?.length ?? 0;
      if (n > 0) found[p] = n;
    }
    expect(Object.keys(found).filter((f) => !(f in KNOWN_REBUILT)), 'a file with a rebuilt context that is not on the list').toEqual([]);
    expect(Object.entries(found).filter(([f, n]) => n > (KNOWN_REBUILT[f] ?? 0)).map(([f, n]) => `${f}: ${n} > ${KNOWN_REBUILT[f] ?? 0}`), 'a file holds more rebuilt contexts than before').toEqual([]);
    expect(Object.keys(KNOWN_REBUILT).filter((f) => !(f in found)), 'a stale entry: the file no longer holds one, delete it from the list').toEqual([]);
  });

  it('the GraphQL field advanceChannelReadState is the very function the monitor acknowledgement calls: if the field gets a wrapper, this fails and the MCP site must go through it (#7856 item 11)', async () => {
    const { resolvers } = await import('../api/graphql/schema/resolvers.js');
    const { readStateMutations } = await import('../../modules/team/api/graphql/schema/resolvers.register.js');
    expect((resolvers as { Mutation: Record<string, unknown> }).Mutation.advanceChannelReadState).toBe(readStateMutations.advanceChannelReadState);
  }, 60_000);

  it('the monitor acknowledgement builds its transaction context with withoutRequestCaches (the advanceChannelReadState site)', () => {
    // #46 slice 4: the monitor acknowledgement lives in teamChatTools.ts (it was in server.ts).
    const text = readFileSync(join(__dirname, '..', 'mcp', 'teamChatTools.ts'), 'utf8');
    const at = text.indexOf('readStateMutations.advanceChannelReadState(');
    expect(at).toBeGreaterThan(0);
    const around = text.slice(at - 600, at);
    expect(around).toContain('withoutRequestCaches(ctx, tx)');
    expect(around).not.toContain('...ctx');
  });
});
