/**
 * amalit-server#8930 (S6) — the preflight for joining a registry with existing accounts: which local names the registry would refuse. READ-ONLY on both
 * sides: it writes no row here and asks the registry only `names/check`. It names names (that is its purpose): the caller prints them to the admin's
 * terminal and writes them to no log, and nothing here logs one.
 *
 * `names/check` is a signed route for a JOINED server, so this can run only after Amalit approved the server. It paces itself to 20 calls a minute and
 * sends at most 100 names a call. A name that starts with `tmp-` is refused by the registry without being asked (the rule of #8946): it is marked.
 */
import { RegistryClientError, type NameCheck } from '@amalit/registry-client';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { isTmpRoot } from '../../auth/lib/principal/mintPrincipal.js';
import { callRegistry } from './registryClient.js';
import { Pacer, realClock, type PaceClock } from './registryPace.js';
import { claimsLeft, readClaimWork, type ClaimWork } from './registryClaimWork.js';

export const CHECK_CALLS_PER_MINUTE = 20;
export const CHECK_NAMES_PER_CALL = 100;
/** The claim limit the operator must ask for: the names to claim and a tenth more. */
export const CLAIM_LIMIT_MARGIN = 1.1;

/** `active`: another server holds it; `taken`: retired or otherwise unavailable; `invalid`: outside the rule or a reserved word; `tmp`: starts with `tmp-`. */
export type RefusalReason = 'active' | 'taken' | 'invalid' | 'tmp';

export interface RefusedName {
  /** `principal`: the name is the root of a principal row; `user` and `org`: the account has none yet and its name would be this. */
  of: 'principal' | 'user' | 'org';
  kind: 'user' | 'org';
  ownerId: string;
  principalId: string | null;
  name: string;
  reason: RefusalReason;
}

export interface PreflightReport {
  refused: RefusedName[];
  /** Live users whose stored handle is not URN-legal: they get a generated handle (a note, not a refusal). */
  illegalHandles: Array<{ userId: string }>;
  counts: {
    activePrincipalsUser: number;
    activePrincipalsOrg: number;
    usersWithoutPrincipal: number;
    orgsWithoutPrincipal: number;
    withReceipt: number;
    toClaim: number;
    /** The names to claim and 10% more. */
    claimLimit: number;
  };
}

export type CheckNames = (names: string[]) => Promise<NameCheck[]>;

export interface PreflightDeps {
  checkNames?: CheckNames;
  clock?: PaceClock;
}

const reasonOf = (answer: NameCheck): RefusalReason | null => {
  if ('error' in answer) return 'invalid';
  return answer.state === 'active' ? 'active' : answer.state === 'taken' ? 'taken' : null;
};

/** The answer for each name: `null` when the registry would take it. `tmp-` names get `tmp` with no call. */
export async function checkNamesPaced(names: string[], deps: PreflightDeps = {}): Promise<Map<string, RefusalReason | null>> {
  const checkNames: CheckNames = deps.checkNames ?? ((batch) => callRegistry((c) => c.checkNames(batch)));
  const pacer = new Pacer(CHECK_CALLS_PER_MINUTE, deps.clock ?? realClock);
  const out = new Map<string, RefusalReason | null>();
  const asked = [...new Set(names)].filter((n) => (isTmpRoot(n) ? (out.set(n, 'tmp'), false) : true));
  for (let i = 0; i < asked.length; i += CHECK_NAMES_PER_CALL) {
    const batch = asked.slice(i, i + CHECK_NAMES_PER_CALL);
    await pacer.turn();
    const answers = await checkNames(batch);
    batch.forEach((name, j) => {
      const answer = answers[j];
      if (!answer) throw new RegistryClientError('REGISTRY_UNAVAILABLE');
      out.set(name, reasonOf(answer));
    });
  }
  return out;
}

/** The report for work already read (the backfill reads it once and reuses it). */
export async function preflightOf(work: ClaimWork, deps: PreflightDeps = {}): Promise<PreflightReport> {
  const names = [...work.principals.map((p) => p.name), ...work.users.flatMap((u) => (u.name ? [u.name] : [])), ...work.orgs.map((o) => o.name)];
  const verdicts = await checkNamesPaced(names, deps);
  const refused: RefusedName[] = [];
  for (const p of work.principals) {
    const reason = verdicts.get(p.name);
    if (reason) refused.push({ of: 'principal', kind: p.kind, ownerId: p.ownerId, principalId: p.principalId, name: p.name, reason });
  }
  for (const u of work.users) {
    const reason = u.name ? verdicts.get(u.name) : null;
    if (reason && u.name) refused.push({ of: 'user', kind: 'user', ownerId: u.userId, principalId: null, name: u.name, reason });
  }
  for (const o of work.orgs) {
    const reason = verdicts.get(o.name);
    if (reason) refused.push({ of: 'org', kind: 'org', ownerId: o.orgId, principalId: null, name: o.name, reason });
  }
  const toClaim = claimsLeft(work);
  return {
    refused,
    illegalHandles: work.users.filter((u) => !u.name).map((u) => ({ userId: u.userId })),
    counts: {
      activePrincipalsUser: work.counts.activePrincipalsUser,
      activePrincipalsOrg: work.counts.activePrincipalsOrg,
      usersWithoutPrincipal: work.users.length,
      orgsWithoutPrincipal: work.orgs.length,
      withReceipt: work.counts.withReceipt,
      toClaim,
      claimLimit: Math.ceil(toClaim * CLAIM_LIMIT_MARGIN),
    },
  };
}

export async function runRegistryPreflight(db: Pick<PrismaClient, '$queryRaw'>, deps: PreflightDeps = {}): Promise<PreflightReport> {
  return preflightOf(await readClaimWork(db), deps);
}
