import { createHash } from 'node:crypto';

export const RATE_CLASSES = ['CREDENTIALS', 'SESSION_CREDENTIALS', 'OUTBOUND', 'WRITES', 'FAN_OUT_READS', 'OTHER_READS'] as const;
export type FieldClass = typeof RATE_CLASSES[number];
/** The classes that fail closed (#1793, Holger): an unreadable policy refuses, even in LOG_ONLY. SESSION_CREDENTIALS behaves like CREDENTIALS here (#9631). */
export const CLOSED_CLASSES: readonly FieldClass[] = ['CREDENTIALS', 'SESSION_CREDENTIALS', 'OUTBOUND'];
export function isClosedClass(fieldClass: FieldClass): boolean { return CLOSED_CLASSES.includes(fieldClass); }
export type EnforcementMode = 'LOG_ONLY' | 'ENFORCING';
export const DEFAULTS: Record<FieldClass, { windowSeconds: number; principalLimit: number; keyLimit: number; ipLimit: number }> = {
  CREDENTIALS: { windowSeconds: 900, principalLimit: 30, keyLimit: 30, ipLimit: 60 },
  // #9631 (QAQT a): the calls that restart and resume workers; one person's fleet of about 41 makes 82 of them in one full restart. LOG_ONLY on every server.
  SESSION_CREDENTIALS: { windowSeconds: 900, principalLimit: 200, keyLimit: 200, ipLimit: 400 },
  OUTBOUND: { windowSeconds: 3600, principalLimit: 60, keyLimit: 60, ipLimit: 120 },
  WRITES: { windowSeconds: 60, principalLimit: 600, keyLimit: 300, ipLimit: 1200 },
  FAN_OUT_READS: { windowSeconds: 60, principalLimit: 300, keyLimit: 120, ipLimit: 600 },
  OTHER_READS: { windowSeconds: 60, principalLimit: 1200, keyLimit: 600, ipLimit: 2400 },
};
export class RateConfigurationError extends Error {
  constructor(message = 'Rate limiter configuration is invalid; serving readiness refused.') { super(message); }
}
/** Fixed text: names the variable and the expected shape, never the value or any parse detail (#4527). */
export const RATE_KEYRING_REFUSAL =
  'Rate limiter configuration is invalid; serving readiness refused. RATE_LIMIT_KEYRING must be set to JSON of the shape '
  + '{"current":"<key id>","keys":{"<key id>":"<64 lowercase hex characters>"}} with one or two keys, one of them the current id.';
export function readRateKeys(env = process.env): { current: string; keys: Map<string, Buffer> } {
  try {
    const value = JSON.parse(env.RATE_LIMIT_KEYRING ?? '');
    if (!value || typeof value.current !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.current) || !value.keys || typeof value.keys !== 'object' || Array.isArray(value.keys)) throw 0;
    const entries = Object.entries(value.keys);
    if (entries.length < 1 || entries.length > 2) throw 0;
    const keys = new Map<string, Buffer>();
    for (const [id, key] of entries) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw 0;
      keys.set(id, Buffer.from(key, 'hex'));
    }
    if (!keys.has(value.current)) throw 0;
    return { current: value.current, keys };
  } catch { throw new RateConfigurationError(RATE_KEYRING_REFUSAL); }
}
/** Fixed text: names the variable and the values it takes, never the value given (#8333, as #4527). */
export const RATE_CREDENTIALS_MODE_REFUSAL =
  'Rate limiter configuration is invalid; serving readiness refused. RATE_LIMIT_CREDENTIALS_MODE must be LOG_ONLY or ENFORCING.';
/**
 * #8333 (gate: option 1, an env-selected seed mode; QYM A / QYR A, a per-deployment choice): the mode the CREDENTIALS
 * policy row is created with. Unset is LOG_ONLY, the column default, so no database that does not set it changes.
 * Exactly `LOG_ONLY` or `ENFORCING`; anything else, empty included, refuses readiness. The caller reads it on every seed,
 * so a bad value is loud even where the row exists, but applies it only when it creates the row: an existing row, and
 * any `setRateLimitPolicy` change to it, is never overwritten. Only the mode: the limits stay `seedLimits`'.
 */
export function readCredentialsSeedMode(env = process.env): EnforcementMode {
  const raw = env.RATE_LIMIT_CREDENTIALS_MODE;
  if (raw === undefined) return 'LOG_ONLY';
  if (raw === 'LOG_ONLY' || raw === 'ENFORCING') return raw;
  throw new RateConfigurationError(RATE_CREDENTIALS_MODE_REFUSAL);
}
export function keyFingerprint(key: Buffer): string { return createHash('sha256').update(key).digest('hex'); }
export function seedLimits(fieldClass: FieldClass) {
  const defaults = DEFAULTS[fieldClass];
  const limits = { ...defaults };
  for (const dim of ['principal', 'key', 'ip'] as const) {
    const raw = process.env[`RATE_LIMIT_${fieldClass}_${dim.toUpperCase()}`];
    if (raw !== undefined) {
      if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > 2147483647) throw new RateConfigurationError();
      limits[`${dim}Limit`] = Number(raw);
    }
  }
  return limits;
}
