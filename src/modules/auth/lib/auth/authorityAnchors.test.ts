import { describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { waitForLockWaitersOfType } from '../../../../shared/test/lockWait.js';
import { retryOnSerializationFailure, TransactionRetrySignal } from '../../../../shared/lib/serializableRetry.js';
import { AuthoritySnapshotStale, authorityAnchorDomain, lockAuthorityAnchors, lockAuthorityAnchorsMixed, type AuthorityAnchor } from './authorityAnchors.js';

describe('authorization anchor locks', () => {
  it.each(['org', 'memory', 'app', 'user', 'connection', 'agent', 'invitation'] as const)(
    'makes a %s revoker wait for an in-flight grant transaction', async (kind) => {
    const anchor = { kind, id: `anchor-${Date.now()}-${Math.random()}` };
    let held!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const grant = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [anchor], 'shared');
      held();
      await gate;
    }, { timeout: 15_000 });
    await holding;

    let revoked = false;
    const revoke = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [anchor], 'exclusive');
      revoked = true;
    }, { timeout: 15_000 });
    try {
      await waitForLockWaitersOfType(db, 'advisory', 1, 2_000);
      expect(revoked).toBe(false);
    } finally {
      release();
      await Promise.allSettled([grant, revoke]);
    }
    expect(revoked).toBe(true);
  });
});

describe('authorityAnchorDomain', () => {
  // The one acquisition order rests on every kind having its own domain key, `hashtext('authorization:<kind>')`. A Record over the
  // kind union is the list: a kind added to the union is a type error here until it is listed, so the pin cannot miss it.
  const KINDS: Record<AuthorityAnchor['kind'], true> = { org: true, memory: true, app: true, user: true, connection: true, invitation: true, agent: true };

  it('gives every kind its own hashtext key, so two kinds never share a domain', async () => {
    const kinds = Object.keys(KINDS) as Array<AuthorityAnchor['kind']>;
    const keys = new Map<number, string>();
    for (const kind of kinds) {
      const [row] = await db.$queryRaw<Array<{ key: number }>>`SELECT hashtext(${authorityAnchorDomain(kind)})::int AS key`;
      expect(keys.get(row.key), `${kind} shares its domain key with ${keys.get(row.key)}`).toBeUndefined();
      keys.set(row.key, kind);
    }
    expect(keys.size).toBe(kinds.length);
    expect(kinds).toHaveLength(7);
  });
});

describe('AuthoritySnapshotStale', () => {
  // #6153: the shared retry no longer names this class; it re-runs on the general signal this class extends.
  it('is the retry signal of `shared`, with its own name and message', () => {
    const stale = new AuthoritySnapshotStale();
    expect(stale).toBeInstanceOf(TransactionRetrySignal);
    expect(stale).toBeInstanceOf(Error);
    expect(stale.name).toBe('AuthoritySnapshotStale');
    expect(stale.message).toBe('Authority snapshot is stale; retry the transaction');
  });

  it('is re-run by the shared retry', async () => {
    // The retry's real backoff is a random wait of up to 10 ms: fake timers keep this test off the wall clock.
    vi.useFakeTimers();
    try {
      let calls = 0;
      const pending = retryOnSerializationFailure(async () => {
        calls++;
        if (calls === 1) throw new AuthoritySnapshotStale();
        return 'decided again';
      });
      await vi.runAllTimersAsync();
      expect(await pending).toBe('decided again');
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a TransactionRetrySignal with no name of its own reports its class name', () => {
    class Custom extends TransactionRetrySignal {}
    expect(new TransactionRetrySignal().name).toBe('TransactionRetrySignal');
    expect(new Custom().name).toBe('Custom');
  });
});

/**
 * #7802 PR 2 (plan revision 4, §5.2; pin P5e): anchors of one kind are taken in the order of their RESOLVED key, `hashtext(id)`,
 * not of their ids. Two ids that hash alike are one lock, so an id order can take the same two keys in opposite orders in two
 * transactions: {P, Z} takes H then hash(Z) while {Q, Z} takes hash(Z) then H, when P < Z < Q and hashtext(P) = hashtext(Q) = H.
 * The pair below was found once with a search (`'p5e-user-' || n`, n up to 300000, on PostgreSQL 17); the first test says so if
 * `hashtext` ever changes, rather than letting the race pass vacuously.
 */
describe('#7802 same-kind anchors are ordered by resolved hash (P5e)', () => {
  const P = 'p5e-user-126850';
  const Q = 'p5e-user-228968';
  const Z = 'p5e-user-15';

  it('the fixture: P and Q hash alike, Z does not, and Z sorts between them', async () => {
    const [r] = await db.$queryRaw<Array<{ p: number; q: number; z: number }>>`SELECT hashtext(${P}) AS p, hashtext(${Q}) AS q, hashtext(${Z}) AS z`;
    expect(r.p).toBe(r.q);
    expect(r.z).not.toBe(r.p);
    expect([P, Q, Z].sort((a, b) => a.localeCompare(b))).toEqual([P, Z, Q]);
  });

  it('two transactions taking colliding user anchors in opposite id order both commit, with no 40P01', async () => {
    let held!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // The gate holds the shared key H, so A queues on it first and B arrives second, which makes the id order's cycle certain.
    const gateTx = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${authorityAnchorDomain('user')}), hashtext(${P}))`;
      held();
      await gate;
    }, { timeout: 20_000 });
    await holding;
    try {
      const a = db.$transaction(async (tx) => { await lockAuthorityAnchors(tx, [{ kind: 'user', id: P }, { kind: 'user', id: Z }], 'exclusive'); }, { timeout: 20_000 });
      await waitForLockWaitersOfType(db, 'advisory', 1, 5_000);
      const b = db.$transaction(async (tx) => { await lockAuthorityAnchors(tx, [{ kind: 'user', id: Q }, { kind: 'user', id: Z }], 'exclusive'); }, { timeout: 20_000 });
      await waitForLockWaitersOfType(db, 'advisory', 2, 5_000);
      release();
      const outcomes = await Promise.allSettled([a, b]);
      const errors = outcomes.flatMap((o) => o.status === 'rejected' ? [String((o.reason as Error)?.message ?? o.reason)] : []);
      expect(errors, errors.join('\n')).toEqual([]);
    } finally {
      release();
      await gateTx.catch(() => undefined);
    }
  }, 40_000);

  it('two ids of one kind that hash alike are taken as ONE lock, exclusive when either is exclusive (no shared-then-exclusive upgrade)', async () => {
    const issued: string[] = [];
    const tx = {
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        issued.push(`${/_shared\(/.test(strings.join('')) ? 'shared' : 'exclusive'} ${values.join(' ')}`);
        return 0;
      },
      $queryRaw: db.$queryRaw.bind(db),
    };
    await lockAuthorityAnchorsMixed(tx as never, [{ kind: 'user', id: P }], [{ kind: 'user', id: Q }]);
    expect(issued).toEqual([`exclusive authorization:user ${P}`]);
    // and when the exclusive one comes first and the shared one after it, the lock stays exclusive
    issued.length = 0;
    await lockAuthorityAnchorsMixed(tx as never, [{ kind: 'user', id: P }, { kind: 'user', id: Q }], [{ kind: 'user', id: P }]);
    expect(issued).toEqual([`exclusive authorization:user ${P}`]);
  });

  it('a kind with one anchor asks for no hash: no extra round trip on the common path', async () => {
    const asked: string[] = [];
    const tx = {
      $executeRaw: async () => 0,
      $queryRaw: async () => { asked.push('queryRaw'); return []; },
    };
    await lockAuthorityAnchors(tx as never, [{ kind: 'user', id: P }, { kind: 'org', id: 'o-1' }, { kind: 'app', id: 'a-1' }], 'shared');
    expect(asked).toEqual([]);
  });
});
