import { createHash, createHmac } from 'node:crypto';
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient, RateLimitPolicy, RateLimitManifest } from '../../../../generated/prisma/index.js';
import { DEFAULTS, RATE_CLASSES, RateConfigurationError, isClosedClass, readRateKeys, keyFingerprint, seedLimits, readCredentialsSeedMode, type FieldClass, type EnforcementMode } from './config.js';
import { normalizeRateAddress, type RateIdentity } from './identity.js';
import { generateId } from '../../../../shared/lib/id.js';
import { runJobPass } from '../../../../shared/lib/telemetry/jobLine.js';
import { RATE_MEMORY_CLASSES, RateMemoryCounter, rateAlias, readRateMemorySettings, type MemoryPolicy, type PendingCount, type RateMemorySettings, type RateMemoryStopResult, type RateMemoryStore, type RatePolicyView } from './memoryCounts.js';

export { RateConfigurationError } from './config.js';
export type { FieldClass } from './config.js';
export type RateTx = Prisma.TransactionClient;
/** The bucket class a count-only call counts in: the class name and this suffix (#9611). */
export const COUNT_ONLY_SUFFIX = ':count';
// PostgreSQL two-int lock space is disjoint from the one-bigint subject lock space.
const RETENTION_MS = 86400_000;
const MAX_COUNT = 9223372036854775807n;
/** Only availability failures are policy-outage decisions; schema/programming faults are never exhaustion. */
function storeUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e=error as {code?:unknown;errorCode?:unknown;meta?:{code?:unknown}};
  const code=String(e.code ?? e.errorCode ?? '');
  if (['P1001','P1002','P1008','P1017','P2024'].includes(code)) return true;
  // Only pool-acquisition expiry, not arbitrary use of a closed/invalid tx.
  if (code==='P2028' && e.meta && 'error' in e.meta &&
    typeof e.meta.error==='string' && e.meta.error.startsWith('Unable to start a transaction')) return true;
  const sqlState=String(e.meta?.code ?? '');
  return code==='P2010' && (sqlState.startsWith('08') || ['53300','57P01','57P02','57P03'].includes(sqlState));
}
function unknownMode(fieldClass: FieldClass): RateDecision {
  observe(fieldClass,'store','UNKNOWN');
  if (isClosedClass(fieldClass)) {
    // Holger #1793: unreadable policy refuses fail-closed classes even during LOG_ONLY; never use a cached mode.
    throw new RateLimited(fieldClass, DEFAULTS[fieldClass].windowSeconds);
  }
  return { admitted: true, retryAfterSeconds: 0, fieldClass };
}
export async function configFence(tx: RateTx, exclusive = false) {
  if (exclusive) await tx.$executeRaw`SELECT pg_advisory_xact_lock(1793, 0)`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(1793, 0)`;
}
/** One actual-key numeric order, including aliases/absent buckets; never includes a window. */
function lockKey(key: string): bigint { return createHash('sha256').update('rate-limit:subject:'+key).digest().readBigInt64BE(); }
async function subjectLocks(tx: RateTx, keys: string[]) {
  const ordered = [...new Set(keys.map(k => lockKey(k)))].sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  for (const key of ordered) await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
}
function validateManifest(manifest: RateLimitManifest | null) {
  const ring = readRateKeys();
  if (!manifest || manifest.keyIds.length < 1 || manifest.keyIds.length > 2 || new Set(manifest.keyIds).size !== manifest.keyIds.length) throw new RateConfigurationError();
  const fingerprints = manifest.fingerprints as Record<string, string>;
  for (const id of manifest.keyIds) {
    const key = ring.keys.get(id);
    if (!key || fingerprints[id] !== keyFingerprint(key)) throw new RateConfigurationError();
  }
  return { manifest, keys: ring.keys };
}
export function validatePolicy(p: RateLimitPolicy): RateLimitPolicy {
  if (!RATE_CLASSES.includes(p.fieldClass as FieldClass) || !['LOG_ONLY','ENFORCING'].includes(p.enforcementMode) ||
    p.windowSeconds !== DEFAULTS[p.fieldClass as FieldClass].windowSeconds || p.retentionSeconds !== 86400 ||
    [p.principalLimit,p.keyLimit,p.ipLimit,p.version].some(n => !Number.isSafeInteger(n) || n < 1 || n > 2147483647)) throw new RateConfigurationError();
  return p;
}
/**
 * #8344: a RATE_LIMIT_CREDENTIALS_MODE that is SET and differs from the stored CREDENTIALS row's mode. Both are checked
 * enum values (`readCredentialsSeedMode` refuses anything else, `validatePolicy` the row), so this carries no raw text.
 */
export interface CredentialsModeDifference { configured: EnforcementMode; stored: EnforcementMode }
/**
 * #8344 (Riana's F1 on #8336): fixed text naming only the two modes. The variable seeds the row only when it is created
 * (#8333), so a value set after the first boot does nothing; this line says so at boot. Never changes the row.
 */
export function credentialsModeDiffersLine(d: CredentialsModeDifference): string {
  return `rate_limit_credentials_mode_differs: RATE_LIMIT_CREDENTIALS_MODE is ${d.configured} but the stored CREDENTIALS policy row is ${d.stored}; `
    + 'the row is unchanged (the variable applies only when the row is created; change the row with setRateLimitPolicy)';
}
/**
 * Boot/first admin use only. Env seeds missing rows, never overwrites DB state; invalid configured keys refuse readiness.
 * #8344: returns the CREDENTIALS mode difference (null when the variable is unset, equal, or the row was just created);
 * it logs nothing itself, because the admin read calls it on every read. `assertRateReadiness` logs it once per boot.
 */
export async function seedRateConfig(tx: RateTx): Promise<{ credentialsModeDiffers: CredentialsModeDifference | null }> {
  await configFence(tx, true);
  const ring = readRateKeys();
  // #8333: judged before the first write, so a bad value refuses with nothing seeded; used only by a create below.
  const credentialsMode = readCredentialsSeedMode();
  const credentialsModeSet = process.env.RATE_LIMIT_CREDENTIALS_MODE !== undefined;
  let credentialsModeDiffers: CredentialsModeDifference | null = null;
  const manifest = await tx.rateLimitManifest.findUnique({ where: { id: 'global' } });
  if (!manifest && (await tx.rateLimitPolicy.count() || await tx.rateLimitBucket.count() || await tx.rateLimitPolicyAudit.count())) throw new RateConfigurationError();
  if (!manifest) await tx.rateLimitManifest.create({ data: { id: 'global', keyIds: [ring.current], fingerprints: { [ring.current]: keyFingerprint(ring.keys.get(ring.current)!) } } });
  for (const fieldClass of RATE_CLASSES) {
    const exists = await tx.rateLimitPolicy.findUnique({ where: { fieldClass } });
    if (!exists && manifest) throw new RateConfigurationError();
    if (!exists) {
      await tx.rateLimitPolicy.create({ data: { fieldClass, ...seedLimits(fieldClass),
        ...(fieldClass === 'CREDENTIALS' ? { enforcementMode: credentialsMode } : {}) } });
    }
    else {
      validatePolicy(exists);
      if (fieldClass === 'CREDENTIALS' && credentialsModeSet && exists.enforcementMode !== credentialsMode) {
        credentialsModeDiffers = { configured: credentialsMode, stored: exists.enforcementMode as EnforcementMode };
      }
    }
  }
  // #9631: a row of a class this release does not know is another release's (a newer one's, during a rolling deploy or after a rollback):
  // it is not counted, not validated and not served. Every class this release knows is present, once, here: the loop above refuses a missing
  // one when a manifest exists and creates it when none did, and the primary key on field_class forbids a second row. (#9763 removed a final
  // count of the known rows that could no longer fire.)
  validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
  return { credentialsModeDiffers };
}
export async function assertRateReadiness(db: PrismaClient) {
  readRateKeys();
  const { credentialsModeDiffers } = await db.$transaction(seedRateConfig);
  // #8344: after the commit, so a refused readiness logs nothing; a warning, never a refusal: the row is the authority.
  if (credentialsModeDiffers) console.warn(credentialsModeDiffersLine(credentialsModeDiffers));
}
/** Read-only health/readiness validation, including a manifest changed by a live overlap transition. */
export async function checkRateConfiguration(db: PrismaClient): Promise<void> {
  readRateKeys();
  try {
    await db.$transaction(async tx => {
      await configFence(tx);
      validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
      const policies=await tx.rateLimitPolicy.findMany({ where: { fieldClass: { in: [...RATE_CLASSES] } } });
      if (policies.length !== RATE_CLASSES.length) throw new RateConfigurationError();
      for (const p of policies) validatePolicy(p);
    });
  } catch(error) {
    // A transient policy-store read error does not take fail-open callers out of service (R209).
    // The health route independently checks the ordinary application DB pool.
    if (!storeUnavailable(error)) throw error;
  }
}
export class RateLimited extends GraphQLError {
  constructor(fieldClass: EnforcedClass, retryAfterSeconds: number) {
    super('Too many requests.', { extensions: { code: 'RATE_LIMITED', fieldClass, retryAfterSeconds } });
  }
}
/**
 * #5486 (cor:api:090:01): the regex-search throttle. Its bucket rows live in the shared table under this class
 * name; it has NO policy row (a new policy class would change what every older instance's readiness check counts), so
 * its numbers are constants here (Holger 2026-11-28: 10 per minute per caller, plus one in flight) read per call.
 */
export const REGEX_SEARCH_CLASS = 'REGEX_SEARCH' as const;
/**
 * #1418 (Holger's ruling 6, 2026-11-11): the server-owned chat turn and judge, 10 each per minute per user and App, in
 * the same constant-window buckets as the regex throttle (no policy row, for the same reason).
 */
export const CHAT_TURN_CLASS = 'CHAT_TURN' as const;
export const CHAT_JUDGE_CLASS = 'CHAT_JUDGE' as const;
/**
 * #6321: appends to an App's personal-data access record per recorded actor, in the same constant-window buckets: 600 a
 * minute for a burst and 20000 a day, because a row cannot be deleted for 13 months. Per actor only: a ceiling the whole App
 * shared would let one caller use it up and stop the record of everyone else.
 */
export const PII_ACCESS_APPEND_CLASS = 'PII_ACCESS_APPEND' as const;
export const PII_ACCESS_APPENDS_PER_WINDOW = 600;
export const PII_ACCESS_APPEND_WINDOW_SECONDS = 60;
export const PII_ACCESS_APPEND_DAY_CLASS = 'PII_ACCESS_APPEND_DAY' as const;
export const PII_ACCESS_APPENDS_PER_DAY = 20_000;
/**
 * #8912: the bounded graph route (`GET /core/v1/graph/memories/:memoryId`), 60 a minute per caller (the principal, or the
 * client address before authentication), in the same constant-window buckets (no policy row, for the same reason).
 */
export const GRAPH_VIEW_CLASS = 'GRAPH_VIEW' as const;
export const GRAPH_VIEW_PER_WINDOW = 60;
export const GRAPH_VIEW_WINDOW_SECONDS = 60;
/**
 * The three forms that need no sign-in, each with a small fixed limit of its own in the same
 * constant-window buckets (no policy row), counted by the address the server sees. The numbers are configuration.
 */
export const CONTACT_FORM_CLASS = 'CONTACT_FORM' as const;
export const CONTACT_FORM_ALL_CLASS = 'CONTACT_FORM_ALL' as const;
export const WAITING_LIST_FORM_CLASS = 'WAITING_LIST_FORM' as const;
export const INVITATION_LOOKUP_CLASS = 'INVITATION_LOOKUP' as const;
type ConstantWindowClass = typeof REGEX_SEARCH_CLASS | typeof CHAT_TURN_CLASS | typeof CHAT_JUDGE_CLASS | typeof PII_ACCESS_APPEND_CLASS
  | typeof PII_ACCESS_APPEND_DAY_CLASS | typeof GRAPH_VIEW_CLASS | typeof CONTACT_FORM_CLASS | typeof CONTACT_FORM_ALL_CLASS
  | typeof WAITING_LIST_FORM_CLASS | typeof INVITATION_LOOKUP_CLASS;
export type EnforcedClass = FieldClass | ConstantWindowClass;
export const REGEX_SEARCH_WINDOW_SECONDS = 60;
export const REGEX_SEARCH_PER_WINDOW = 10;
export const CHAT_TURN_WINDOW_SECONDS = 60;
export const CHAT_TURN_PER_WINDOW = 10;
/** Privacy-bounded metrics only. No subject, token, proof, IP or request text can enter here. */
function observe(fieldClass: EnforcedClass, dimension: 'principal'|'key'|'ip'|'store', mode: string) {
  console.info('rate-limit-observation', { fieldClass, dimension, mode });
}
/** A disconnected caller transaction cannot be repaired by a savepoint. Keep
 * the deciding failure rather than replacing it with the rollback's error. */
async function restoreSavepoint(tx: RateTx, name: 'rate_limit_policy'|'rate_limit_admission', original: unknown) {
  try {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
  } catch {
    throw original;
  }
}
/** Policy read failures are separate from malformed configuration; rollback restores a usable caller transaction. */
async function policySnapshot(tx: RateTx, fieldClass: FieldClass) {
  await tx.$executeRawUnsafe('SAVEPOINT rate_limit_policy');
  try {
    if (!await tx.rateLimitManifest.findUnique({ where: { id: 'global' } })) await seedRateConfig(tx);
    await configFence(tx);
    const p=await tx.rateLimitPolicy.findUnique({ where: { fieldClass } });
    if (!p) throw new RateConfigurationError();
    validatePolicy(p);
    const {manifest,keys}=validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT rate_limit_policy');
    return {p,manifest,keys};
  } catch(error) {
    await restoreSavepoint(tx,'rate_limit_policy',error);
    if (storeUnavailable(error)) return null;
    throw error;
  }
}
function validateIdentity(identity: RateIdentity) {
  if (!identity.principal && !identity.ip) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  if (identity.internal && (!identity.principal?.startsWith('APP:') || identity.key || identity.ip)) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
}
export interface RateDecision { admitted: boolean; retryAfterSeconds: number; fieldClass: FieldClass }
/**
 * A weighted operation's charge (#8699, cor:api:260:02 QAET): the units one admission spends from each budget. A whole
 * number from 1; anything else is a programming error, refused before the store is touched.
 */
function validateWeight(weight: number): bigint {
  if (!Number.isSafeInteger(weight) || weight < 1) throw new RateConfigurationError();
  return BigInt(weight);
}

/**
 * Caller supplies the transaction: consent proof and counters share commit/rollback. `weight` (default 1) is what an
 * admitted call spends from each budget. Whether to admit is judged as for one unit: a budget with room admits, and the
 * weight is then spent in full, so a weighted call may take a budget past its limit (the next call is refused).
 */
export async function admitRateInTx(tx: RateTx, fieldClass: FieldClass, identity: RateIdentity, weight = 1, countOnly = false): Promise<RateDecision> {
  readRateKeys(); // Configuration/readiness failures are never a store-outage fail-open path.
  validateIdentity(identity);
  const units = validateWeight(weight);
  const snapshot=await policySnapshot(tx,fieldClass);
  if (!snapshot) return unknownMode(fieldClass);
  const {p,manifest,keys}=snapshot;
  const closed = isClosedClass(fieldClass);
  if (!identity.ip && !identity.internal) {
    observe(fieldClass, 'ip', p.enforcementMode);
    if (closed && p.enforcementMode === 'ENFORCING' && !countOnly) throw new RateLimited(fieldClass, p.windowSeconds);
  }
  // #9611 second amendment: a count-only call counts in a bucket class of its own, which no refusing call reads, so it never uses up the
  // limit that sign-in, token refresh and the older calls share. The class's policy and limits still decide `over` (for the log).
  const bucketClass = countOnly ? `${fieldClass}${COUNT_ONLY_SUFFIX}` : fieldClass;
  const dimensions: Array<{ dim: 'principal'|'key'|'ip'; subject: string; limit: number }> = [];
  if (identity.principal) dimensions.push({ dim: 'principal', subject: identity.principal, limit: p.principalLimit });
  if (identity.key) dimensions.push({ dim: 'key', subject: identity.key, limit: p.keyLimit });
  if (identity.ip) dimensions.push({ dim: 'ip', subject: identity.ip, limit: p.ipLimit });
  const aliases = dimensions.map(d => ({ ...d, aliases: manifest.keyIds.map(id => rateAlias(id, keys.get(id)!, bucketClass, d.dim, d.subject)) }));
  // A savepoint contains an aborted SQL statement before a fail-open decision; no partial counter writes survive.
  await tx.$executeRawUnsafe('SAVEPOINT rate_limit_admission');
  try {
    await subjectLocks(tx, aliases.flatMap(d => d.aliases.map(s => `${bucketClass}:${d.dim}:${s}`)));
    const [{ now }] = await tx.$queryRaw<Array<{now: Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
    const windowStart = new Date(Math.floor(now.getTime() / (p.windowSeconds * 1000)) * p.windowSeconds * 1000);
    const retry = Math.max(1, Math.ceil((windowStart.getTime() + p.windowSeconds*1000 - now.getTime()) / 1000));
    const counts: Array<{ dim: typeof aliases[number]; used: bigint }> = [];
    let over = false;
    for (const d of aliases) {
      const rows = await tx.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension: d.dim, subject: { in: d.aliases }, windowStart }, select: { used: true } });
      const used = rows.reduce((m,r) => r.used > m ? r.used : m, 0n);
      counts.push({ dim: d, used });
      if (used >= BigInt(d.limit)) { over = true; observe(fieldClass, d.dim, p.enforcementMode); }
    }
    if (over && p.enforcementMode === 'ENFORCING' && !countOnly) throw new RateLimited(fieldClass, retry);
    for (const { dim: d, used } of counts) for (const subject of d.aliases) {
      if (used > MAX_COUNT - units) throw new RateConfigurationError();
      await tx.rateLimitBucket.upsert({ where: { fieldClass_dimension_subject_windowStart: { fieldClass: bucketClass, dimension: d.dim, subject, windowStart } },
        create: { id: generateId(), fieldClass: bucketClass, dimension: d.dim, subject, windowStart, used: used+units, expiresAt: new Date(windowStart.getTime()+p.windowSeconds*1000+RETENTION_MS) }, update: { used: used+units } });
    }
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT rate_limit_admission');
    return { admitted: true, retryAfterSeconds: over ? retry : 0, fieldClass };
  } catch (error) {
    await restoreSavepoint(tx,'rate_limit_admission',error);
    if (error instanceof RateLimited || error instanceof RateConfigurationError || !storeUnavailable(error)) throw error;
    observe(fieldClass, 'store', p.enforcementMode);
    if (p.enforcementMode === 'ENFORCING' && closed) throw new RateLimited(fieldClass, p.windowSeconds);
    return { admitted: true, retryAfterSeconds: 0, fieldClass };
  }
}
/**
 * `countOnly` (#9611, Xabat's amendment): the call is counted as in LOG_ONLY and never refused for being over a limit or for having
 * no address, whatever mode the class has on this server. An unreadable policy or counter store still refuses a closed class.
 */
export async function admitRate(db: PrismaClient, fieldClass: FieldClass, identity: RateIdentity, weight = 1, countOnly = false) {
  const ring = readRateKeys();
  validateIdentity(identity);
  const units = validateWeight(weight);
  if (!RATE_CLASSES.includes(fieldClass)) throw new RateConfigurationError();
  // #9622: a busy class this process last read as LOG_ONLY is counted in memory, with no database statement.
  const memory = rateMemoryCounters.get(db);
  if (memory) {
    if (memory.count(fieldClass, identity, units, countOnly, ring.keys)) {
      if (!identity.ip && !identity.internal) observe(fieldClass, 'ip', 'LOG_ONLY');
      return { admitted: true, retryAfterSeconds: 0, fieldClass } satisfies RateDecision;
    }
    // Counted exactly; if the class has just turned ENFORCING, what memory held for it is written first.
    await memory.settled(fieldClass);
  }
  try { return await db.$transaction(tx => admitRateInTx(tx, fieldClass, identity, weight, countOnly)); }
  catch (error) {
    if (!storeUnavailable(error)) throw error;
    return unknownMode(fieldClass);
  }
}
// A GraphQL operation shares one Context across sibling aliases. Queue BEFORE
// opening admission transactions, so one wide operation cannot occupy the pool
// with connections all waiting on its own principal. Every alias still charges.
const operationAdmissions=new WeakMap<object,Promise<void>>();
export async function admitOperationRate(operation: object, db: PrismaClient, fieldClass: FieldClass, identity: RateIdentity, weight = 1, countOnly = false) {
  const previous=operationAdmissions.get(operation) ?? Promise.resolve();
  let release!:()=>void;
  const done=new Promise<void>(r=>release=r);
  operationAdmissions.set(operation,done);
  await previous;
  try {return await admitRate(db,fieldClass,identity,weight,countOnly);}
  finally {release();if(operationAdmissions.get(operation)===done)operationAdmissions.delete(operation);}
}
/** Cleanup uses the same config→subject order and checks expiry after waits; never refreshes a refusal. */
export async function cleanupRateBuckets(db: PrismaClient, take = 200) {
  return db.$transaction(async tx => {
    await configFence(tx);
    // One fleet-wide cleanup batch owns candidate selection at a time, so
    // processes do not select the same rows before waiting on subject locks.
    const [{ acquired }] = await tx.$queryRaw<Array<{acquired:boolean}>>`SELECT pg_try_advisory_xact_lock(1793, 1) AS acquired`;
    if (!acquired) return {count:0};
    const candidates = await tx.rateLimitBucket.findMany({ where: { expiresAt: { lt: new Date() } }, take: Math.min(200,Math.max(1,take)), orderBy: { expiresAt: 'asc' } });
    await subjectLocks(tx,candidates.map(r => `${r.fieldClass}:${r.dimension}:${r.subject}`));
    const [{now}] = await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
    return tx.rateLimitBucket.deleteMany({ where: { id: { in: candidates.map(r => r.id) }, expiresAt: { lt: now } } });
  });
}

/** #9622: the counter of each database client whose server started memory counting; none (exact counting) otherwise. */
const rateMemoryCounters = new WeakMap<object, RateMemoryCounter>();
/** #9622: the name of the memory write's `job.pass` line (jobLine.ts). */
export const RATE_MEMORY_FLUSH_JOB = 'rate-memory-flush';

/** #9709: how long after the stop's budget the database cancels a write that is still waiting (the budget's own timer fires first). */
const STOP_WRITE_GRACE_MS = 250;

/** #9622: the database side of the memory counter, in the exact path's lock order. */
export function rateMemoryStore(db: PrismaClient): RateMemoryStore {
  return {
    async readPolicies(): Promise<RatePolicyView | null> {
      try {
        return await db.$transaction(async tx => {
          await configFence(tx);
          validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
          const rows = await tx.rateLimitPolicy.findMany({ where: { fieldClass: { in: [...RATE_MEMORY_CLASSES] } } });
          if (rows.length !== RATE_MEMORY_CLASSES.length) throw new RateConfigurationError();
          const policies = new Map<FieldClass, MemoryPolicy>();
          for (const row of rows) {
            const p = validatePolicy(row);
            policies.set(p.fieldClass as FieldClass, { mode: p.enforcementMode as EnforcementMode, principalLimit: p.principalLimit, keyLimit: p.keyLimit, ipLimit: p.ipLimit });
          }
          const before = Date.now();
          const [{ now }] = await tx.$queryRaw<Array<{now: Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
          const after = Date.now();
          return { policies, clockOffsetMs: now.getTime() - Math.round((before + after) / 2) };
        });
      } catch (error) {
        if (storeUnavailable(error)) return null;
        throw error;
      }
    },
    async write(batch: readonly PendingCount[], policies: ReadonlyMap<FieldClass, MemoryPolicy> | null, options?: { timeoutMs?: number }): Promise<void> {
      if (batch.length === 0) return;
      await db.$transaction(async tx => {
        // #9709: a write the shutdown gave a budget has a statement timeout and a lock timeout, PER STATEMENT (not per transaction), set
        // transaction-locally (`true`): the connection is back to its defaults at commit or rollback, and the pool never carries them
        // into another request. A statement that waits (the fence, a lock, a slow table) is cancelled by the database, which a Prisma
        // transaction timeout does not do (it only fails the transaction after the statement returns), so the disconnect that follows
        // the stop does not wait for it. The grace lets the caller's own timer win.
        if (options?.timeoutMs) {
          const ms = String(Math.max(1, Math.ceil(options.timeoutMs)) + STOP_WRITE_GRACE_MS);
          await tx.$executeRaw`SELECT set_config('statement_timeout', ${ms}, true), set_config('lock_timeout', ${ms}, true)`;
        }
        // Today's order (admitRateInTx, cleanupRateBuckets): the shared config fence, then the subject locks in one numeric order.
        await configFence(tx);
        const { manifest } = validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
        // The manifest read under the fence decides the aliases: a rotation since the call loses no count and counts none twice.
        const counts = batch.map(c => ({ c, aliases: manifest.keyIds.map(id => {
          const alias = c.aliases.get(id);
          if (!alias) throw new RateConfigurationError();
          return alias;
        }) }));
        await subjectLocks(tx, counts.flatMap(({ c, aliases }) => aliases.map(a => `${c.bucketClass}:${c.dim}:${a}`)));
        const windows = [...new Set(batch.map(c => c.windowStartMs))].map(ms => new Date(ms));
        const rows = await tx.rateLimitBucket.findMany({
          where: { subject: { in: counts.flatMap(x => x.aliases) }, windowStart: { in: windows } },
          select: { fieldClass: true, dimension: true, subject: true, windowStart: true, used: true },
        });
        const usedOf = new Map(rows.map(r => [`${r.fieldClass}\u0000${r.dimension}\u0000${r.subject}\u0000${r.windowStart.getTime()}`, r.used]));
        const out: Array<{ fieldClass: string; dim: string; subject: string; windowStart: string; used: string; expiresAt: string }> = [];
        for (const { c, aliases } of counts) {
          // As the exact path: the highest count among the aliases, plus these units, on every alias.
          const used = aliases.reduce((m, a) => {
            const u = usedOf.get(`${c.bucketClass}\u0000${c.dim}\u0000${a}\u0000${c.windowStartMs}`) ?? 0n;
            return u > m ? u : m;
          }, 0n);
          if (used > MAX_COUNT - c.units) throw new RateConfigurationError();
          const next = used + c.units;
          const policy = policies?.get(c.fieldClass);
          const limit = policy ? { principal: policy.principalLimit, key: policy.keyLimit, ip: policy.ipLimit }[c.dim] : undefined;
          if (limit !== undefined && next > BigInt(limit)) observe(c.fieldClass, c.dim, policy!.mode);
          const windowSeconds = DEFAULTS[c.fieldClass].windowSeconds;
          for (const subject of aliases) out.push({
            fieldClass: c.bucketClass, dim: c.dim, subject, windowStart: new Date(c.windowStartMs).toISOString(), used: next.toString(),
            expiresAt: new Date(c.windowStartMs + windowSeconds * 1000 + RETENTION_MS).toISOString(),
          });
        }
        // One statement for the batch. Rows are unique per (class, dimension, alias, window), so no row is named twice.
        await tx.$executeRaw`
          INSERT INTO rate_limit_buckets (id, field_class, dimension, subject, window_start, used, expires_at)
          SELECT * FROM unnest(${out.map(() => generateId())}::text[], ${out.map(o => o.fieldClass)}::text[], ${out.map(o => o.dim)}::text[],
            ${out.map(o => o.subject)}::text[], ${out.map(o => o.windowStart)}::timestamp(3)[], ${out.map(o => o.used)}::bigint[],
            ${out.map(o => o.expiresAt)}::timestamp(3)[])
          ON CONFLICT (field_class, dimension, subject, window_start) DO UPDATE SET used = EXCLUDED.used`;
      });
    },
  };
}

export interface RateMemoryHandle {
  /** The counter (tests read its counts and its dropped total). */
  readonly counter: RateMemoryCounter;
  /** Runs one interval now: the policy read, then the write. */
  flushNow(): Promise<number>;
  /** Stops the timer and counting, then writes what memory holds: the shutdown step. With `budgetMs` (#9709) it ends in that time and reports what it dropped. */
  stop(options?: { budgetMs?: number }): Promise<RateMemoryStopResult>;
}

function errorCode(error: unknown): string {
  const raw = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof raw === 'string' && /^(P\d{4}|[0-9A-Z]{5})$/.test(raw)) return raw;
  return error instanceof RateConfigurationError ? 'RATE_CONFIGURATION' : 'UNKNOWN';
}

/**
 * #9622: start counting the busy classes in memory for `db`: one policy read now, then one interval every `intervalMs`. A bad
 * setting refuses (RateConfigurationError) before anything starts. A failed interval is reported and the next one runs.
 */
export async function startRateMemoryCounting(db: PrismaClient, options: { settings?: RateMemorySettings; store?: RateMemoryStore; clock?: () => number } = {}): Promise<RateMemoryHandle> {
  const settings = options.settings ?? readRateMemorySettings();
  if (rateMemoryCounters.has(db)) throw new Error('rate memory counting is already started for this database client');
  const counter = new RateMemoryCounter(options.store ?? rateMemoryStore(db), settings, options.clock);
  const pass = () => runJobPass(RATE_MEMORY_FLUSH_JOB, () => counter.tick(), { didWork: written => written > 0 });
  const report = (error: unknown) => console.error('rate-limit memory write failed', { code: errorCode(error) });
  rateMemoryCounters.set(db, counter);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => { void pass().catch(report).finally(schedule); }, settings.intervalMs);
    timer.unref();
  };
  await pass().catch(report);
  schedule();
  return {
    counter,
    flushNow: () => counter.tick(),
    async stop(stopOptions) {
      if (stopped) return { written: 0, dropped: 0, droppedUnits: 0n };
      stopped = true;
      clearTimeout(timer);
      try { return await counter.stop(stopOptions); }
      finally { if (rateMemoryCounters.get(db) === counter) rateMemoryCounters.delete(db); }
    },
  };
}

/**
 * #9622: what a server calls after `assertRateReadiness`: starts memory counting (not under NODE_ENV=test, where a test starts its
 * own) and returns the shutdown step that writes what memory holds, after the requests have drained. A bad setting refuses the start.
 */
export async function startServerRateMemoryCounting(db: PrismaClient): Promise<(budgetMs?: number) => Promise<string>> {
  if (process.env.NODE_ENV === 'test') return async () => 'ok';
  const handle = await startRateMemoryCounting(db);
  // Counts dropped inside the budget are reported by the stop itself; they are not a failed step (both classes count LOG_ONLY).
  return budgetMs => handle.stop(budgetMs === undefined ? undefined : { budgetMs }).then(() => 'ok', error => `rejected:${errorCode(error)}`);
}

/**
 * #5486: admit one regex statement for the caller: a fixed 60 s window of at most REGEX_SEARCH_PER_WINDOW per
 * PRINCIPAL (a second credential of the same person shares the count; an identity with no principal is counted by its
 * IP). A refused attempt is not counted. Same keyed, aliased, locked buckets as admitRateInTx. An unavailable store
 * admits (a read class, as FAN_OUT_READS); a bad keyring or manifest refuses like every other admission.
 */
export async function admitRegexSearchRate(db: PrismaClient, identity: RateIdentity): Promise<void> {
  await admitConstantWindow(db, REGEX_SEARCH_CLASS, REGEX_SEARCH_PER_WINDOW, REGEX_SEARCH_WINDOW_SECONDS, identity);
}

/**
 * #1418: admit one server-owned chat turn (`CHAT_TURN`) or judge (`CHAT_JUDGE`) for a signed-in user in one App: at most
 * {@link CHAT_TURN_PER_WINDOW} per {@link CHAT_TURN_WINDOW_SECONDS} s, counted per (user, App), never per anything the
 * request carries (cor:api:260:02). A refused attempt is not counted; refused with `RATE_LIMITED` and `retryAfterSeconds`.
 */
export async function admitChatTurnRate(
  db: PrismaClient,
  kind: typeof CHAT_TURN_CLASS | typeof CHAT_JUDGE_CLASS,
  who: { userId: string; appId: string | null },
): Promise<void> {
  const identity: RateIdentity = { principal: `USER:${who.userId}|APP:${who.appId ?? '-'}`, internal: false };
  await admitConstantWindow(db, kind, CHAT_TURN_PER_WINDOW, CHAT_TURN_WINDOW_SECONDS, identity);
}

/** #8912: admit one read of the bounded graph route for the caller; refused with `RATE_LIMITED` and `retryAfterSeconds`. */
export async function admitGraphViewRate(db: PrismaClient, identity: RateIdentity): Promise<void> {
  await admitConstantWindow(db, GRAPH_VIEW_CLASS, GRAPH_VIEW_PER_WINDOW, GRAPH_VIEW_WINDOW_SECONDS, identity);
}

/**
 * #6321: admit one append to a personal-data access record for `actor` (`USER:<id>` or `WORKER:<id>`, the one the row will
 * name), so two workers one person hosts do not spend each other's allowance.
 */
export async function admitPiiAccessAppendRate(db: PrismaClient, actor: string): Promise<void> {
  await admitConstantWindow(db, PII_ACCESS_APPEND_CLASS, PII_ACCESS_APPENDS_PER_WINDOW, PII_ACCESS_APPEND_WINDOW_SECONDS, { principal: actor, internal: false });
  await admitConstantWindow(db, PII_ACCESS_APPEND_DAY_CLASS, PII_ACCESS_APPENDS_PER_DAY, 86_400, { principal: actor, internal: false });
}

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = raw === undefined || !/^\d{1,9}$/.test(raw.trim()) ? NaN : Number(raw.trim());
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};
export class SharedAddressesError extends Error {
  constructor(entry: string, why: string) {
    super(`PUBLIC_FORM_SHARED_ADDRESSES: ${JSON.stringify(entry)} ${why}. Each entry is one IP address.`);
    this.name = 'SharedAddressesError';
  }
}
/**
 * The addresses of the hosts that send the public forms on behalf of every visitor (the portal's server), from
 * `PUBLIC_FORM_SHARED_ADDRESSES`: a comma-separated list of single IP addresses, each in the form the limiter counts. Unset or
 * empty is the empty set: every address is strict. A bad entry throws, naming it; it is never ignored.
 */
export function parseSharedFormAddresses(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (raw === undefined || raw.trim() === '') return out;
  for (const piece of raw.split(',')) {
    const entry = piece.trim();
    if (entry === '') throw new SharedAddressesError(piece, 'is empty (a stray comma)');
    const normal = entry.includes('/') || entry.includes('%') ? undefined : normalizeRateAddress(entry);
    if (!normal) throw new SharedAddressesError(entry, 'is not a single IP address');
    out.add(normal);
  }
  return out;
}
/** The limits of the three public forms, read per call from the environment; a value that is not a whole number from 1 is ignored. */
export function publicFormLimits(env: Record<string, string | undefined> = process.env) {
  return {
    contact: { perAddress: positiveInt(env.PUBLIC_FORM_CONTACT_PER_ADDRESS, 5), windowSeconds: 3600 },
    contactAll: { perWindow: positiveInt(env.PUBLIC_FORM_CONTACT_PER_DAY, 100), windowSeconds: 86_400 },
    waitingList: { perAddress: positiveInt(env.PUBLIC_FORM_WAITLIST_PER_ADDRESS, 10), windowSeconds: 3600 },
    invitation: { perAddress: positiveInt(env.PUBLIC_FORM_INVITATION_PER_ADDRESS, 60), windowSeconds: 900 },
    /** For an address in PUBLIC_FORM_SHARED_ADDRESSES, where every visitor is one address: the per-address hourly numbers do not apply. */
    shared: {
      waitingList: { perAddress: positiveInt(env.PUBLIC_FORM_SHARED_WAITLIST_PER_ADDRESS, 120), windowSeconds: 3600 },
      invitation: { perAddress: positiveInt(env.PUBLIC_FORM_SHARED_INVITATION_PER_ADDRESS, 600), windowSeconds: 900 },
    },
  };
}
let parsedShared: { raw: string | undefined; addresses: Set<string> } | undefined;
/**
 * The set `PUBLIC_FORM_SHARED_ADDRESSES` names, parsed once per distinct value (#9648 item 7): boot parses it first
 * (applyTrustProxy), so a bad value has refused boot by the time a call arrives, and a call reads the kept set instead of
 * splitting and normalizing the list again. A value that does not parse is never kept: it throws on every call, as before.
 */
export function sharedFormAddresses(raw: string | undefined): ReadonlySet<string> {
  if (parsedShared && parsedShared.raw === raw) return parsedShared.addresses;
  const addresses = parseSharedFormAddresses(raw);
  parsedShared = { raw, addresses };
  return addresses;
}
/** The caller of a public form is its address; a call with none the server could read shares one name, never skips the limit. */
function isSharedAddress(identity: RateIdentity | undefined, env: Record<string, string | undefined>): boolean {
  return !!identity?.ip && sharedFormAddresses(env.PUBLIC_FORM_SHARED_ADDRESSES).has(identity.ip);
}
/** #9648: the one observation for a call with no address the server could read; fixed text, nothing of the request in it. */
function addressIdentity(fieldClass: EnforcedClass, identity: RateIdentity | undefined): RateIdentity {
  if (identity?.ip) return { ip: identity.ip, internal: false };
  observe(fieldClass, 'ip', 'NO_ADDRESS');
  return { principal: 'ADDRESS:UNKNOWN', internal: false };
}
/** one contact-form send. Refused beyond the address's hourly limit, then beyond the daily cap all addresses share; an unreadable store refuses. */
export async function admitContactFormRate(db: PrismaClient, identity: RateIdentity | undefined, env: Record<string, string | undefined> = process.env): Promise<void> {
  const l = publicFormLimits(env);
  // A shared address carries every visitor: only the daily cap, which does not depend on the address, applies there.
  if (!isSharedAddress(identity, env)) {
    await admitConstantWindow(db, CONTACT_FORM_CLASS, l.contact.perAddress, l.contact.windowSeconds, addressIdentity(CONTACT_FORM_CLASS, identity), true);
  }
  await admitConstantWindow(db, CONTACT_FORM_ALL_CLASS, l.contactAll.perWindow, l.contactAll.windowSeconds, { principal: 'ALL', internal: false }, true);
}
/** one waiting-list write. An unreadable store serves it (a write class, as WRITES). */
export async function admitWaitingListRate(db: PrismaClient, identity: RateIdentity | undefined, env: Record<string, string | undefined> = process.env): Promise<void> {
  const l = publicFormLimits(env);
  const n = isSharedAddress(identity, env) ? l.shared.waitingList : l.waitingList;
  await admitConstantWindow(db, WAITING_LIST_FORM_CLASS, n.perAddress, n.windowSeconds, addressIdentity(WAITING_LIST_FORM_CLASS, identity));
}
/** one invitation-code lookup (a credential-like read). An unreadable store refuses, as CREDENTIALS. */
export async function admitInvitationLookupRate(db: PrismaClient, identity: RateIdentity | undefined, env: Record<string, string | undefined> = process.env): Promise<void> {
  const l = publicFormLimits(env);
  const n = isSharedAddress(identity, env) ? l.shared.invitation : l.invitation;
  await admitConstantWindow(db, INVITATION_LOOKUP_CLASS, n.perAddress, n.windowSeconds, addressIdentity(INVITATION_LOOKUP_CLASS, identity), true);
}

/** #9648: the retry hint of a call refused because the limit store could not be read: short, as the outage is not the window. */
export const STORE_UNREADABLE_RETRY_SECONDS = 5;
/** The constant-window admission the regex throttle, the chat turn and the access record share: keyed, aliased, locked buckets. `failClosed`: an unreadable store refuses. Exported for the test of that refusal's retry clamp (#9753): no caller passes a window under it. */
export async function admitConstantWindow(db: PrismaClient, fieldClass: ConstantWindowClass, perWindow: number, windowSeconds: number, identity: RateIdentity, failClosed = false): Promise<void> {
  readRateKeys();
  validateIdentity(identity);
  const dim = identity.principal ? 'principal' as const : 'ip' as const;
  const subject = identity.principal ?? identity.ip!;
  try {
    await db.$transaction(async tx => {
      const manifest = await tx.rateLimitManifest.findUnique({ where: { id: 'global' } });
      if (!manifest) await seedRateConfig(tx);
      await configFence(tx);
      const { manifest: m, keys } = validateManifest(await tx.rateLimitManifest.findUnique({ where: { id: 'global' } }));
      const aliases = m.keyIds.map(id => `${id}:${createHmac('sha256', keys.get(id)!).update(JSON.stringify(['v1',fieldClass,dim,subject])).digest('hex')}`);
      await subjectLocks(tx, aliases.map(s => `${fieldClass}:${dim}:${s}`));
      const [{ now }] = await tx.$queryRaw<Array<{now: Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
      const windowMs = windowSeconds * 1000;
      const windowStart = new Date(Math.floor(now.getTime() / windowMs) * windowMs);
      const retry = Math.max(1, Math.ceil((windowStart.getTime() + windowMs - now.getTime()) / 1000));
      const rows = await tx.rateLimitBucket.findMany({ where: { fieldClass: fieldClass, dimension: dim, subject: { in: aliases }, windowStart }, select: { used: true } });
      const used = rows.reduce((mx, r) => r.used > mx ? r.used : mx, 0n);
      if (used >= BigInt(perWindow)) { observe(fieldClass, dim, 'ENFORCING'); throw new RateLimited(fieldClass, retry); }
      for (const subj of aliases) await tx.rateLimitBucket.upsert({
        where: { fieldClass_dimension_subject_windowStart: { fieldClass: fieldClass, dimension: dim, subject: subj, windowStart } },
        create: { id: generateId(), fieldClass: fieldClass, dimension: dim, subject: subj, windowStart, used: used + 1n, expiresAt: new Date(windowStart.getTime() + windowMs + RETENTION_MS) },
        update: { used: used + 1n } });
    });
  } catch (error) {
    if (error instanceof RateLimited || error instanceof RateConfigurationError || !storeUnavailable(error)) throw error;
    observe(fieldClass, 'store', 'ENFORCING');
    // #9648: an unreadable store is not a full window of waiting; the caller may try again soon, the store may be back.
    if (failClosed) throw new RateLimited(fieldClass, Math.min(windowSeconds, STORE_UNREADABLE_RETRY_SECONDS));
  }
}

/**
 * #5486, #5498 (cor:api:090:01): one regex statement in flight per caller, across the FLEET. A second concurrent attempt
 * is refused (not queued) with the same RATE_LIMITED code; the wait it names is the statement budget, the longest the
 * first can still run, because provider.regexSearch applies `SET LOCAL statement_timeout` of regexSearchTimeoutMs() to
 * its own transaction (#415 slice 1).
 *
 * The slot is decided by `takeSlot`, which `run` must hand to the provider: a transaction-scoped advisory lock
 * (`pg_try_advisory_xact_lock`) taken inside regexSearch's own transaction before the statement, so it is released at
 * commit, rollback and a statement-timeout cancel, never left on a pooled connection's session. Its key is
 * {@link regexSlotKey}: the identity the 10-per-60s window counts (the principal; the client address when there is
 * none), never anything from the request. The in-memory set is only an early refusal within this process, so a
 * same-process second attempt is refused before it spends the window; the lock decides.
 */
const regexInFlight = new Set<string>();
/** The caller's slot key text: the window's identity, class-prefixed so it cannot meet another lock class's key. */
export function regexSlotKey(identity: RateIdentity): string {
  return `regex-search:${identity.principal ?? `ip:${identity.ip ?? ''}`}`;
}
/** Takes the caller's fleet-wide slot in `tx` or refuses; given to `run` by {@link withRegexSearchSlot}. */
export type RegexSlot = (tx: Prisma.TransactionClient) => Promise<void>;
export async function withRegexSearchSlot<T>(db: PrismaClient, identity: RateIdentity, budgetMs: number, run: (takeSlot: RegexSlot) => Promise<T>): Promise<T> {
  const key = regexSlotKey(identity);
  const refusal = () => new RateLimited(REGEX_SEARCH_CLASS, Math.max(1, Math.ceil(budgetMs / 1000)));
  if (regexInFlight.has(key)) throw refusal();
  regexInFlight.add(key);
  try {
    await admitRegexSearchRate(db, identity);
    // hashtextextended: a 64-bit key, so a collision with another caller (which would refuse them) is negligible.
    return await run(async (tx) => {
      const [{ taken }] = await tx.$queryRaw<Array<{ taken: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS taken`;
      if (!taken) throw refusal();
    });
  } finally { regexInFlight.delete(key); }
}
