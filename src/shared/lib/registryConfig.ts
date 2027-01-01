/**
 * amalit-server#8921 — the registry settings: this server is an island (the three variables unset) or has joined a
 * registry (all three set). Read from the environment only. No message here ever holds a value: the keyring carries
 * private keys.
 *
 * It lives in `shared` because the memory-only server checks it at boot and loads nothing of `fed`
 * (`composition/test/memoryOnlyImports6899.test.ts`); `fed` imports it from here.
 */
import { createHash, createPrivateKey, createPublicKey, type JsonWebKey } from 'node:crypto';

export interface RegistryConfig {
  url: string;
  serverId: string;
  /** One or two. The first signs; a second is kept during a key change. */
  keys: Array<{ kid: string; privateJwk: JsonWebKey }>;
}

export class RegistryConfigError extends Error {
  constructor(message: string) {
    super(`${message} See docs/engineering/registry-mode.md.`);
    this.name = 'RegistryConfigError';
  }
}

const NAMES = ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING'] as const;
/** The registry's own rule for a server's id. */
const SERVER_ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;

/** The RFC 7638 SHA-256 thumbprint of an Ed25519 public key `x`. */
const thumbprint = (x: string): string =>
  createHash('sha256').update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })).digest('base64url');

function parseUrl(raw: string, production: boolean): string {
  const bad = new RegistryConfigError(
    'REGISTRY_URL must be an https address with no path, query or credentials (outside production, http://localhost is allowed).',
  );
  let url: URL;
  try { url = new URL(raw); } catch { throw bad; }
  const localDev = !production && url.protocol === 'http:' && url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !localDev) throw bad;
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw bad;
  return url.origin;
}

function parseKey(entry: unknown): RegistryConfig['keys'][number] {
  const notAKey = new RegistryConfigError('REGISTRY_SERVER_KEYRING holds a key that is not an Ed25519 private JWK.');
  if (typeof entry !== 'object' || entry === null) throw notAKey;
  const jwk = entry as JsonWebKey & { kid?: unknown };
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.d !== 'string' || typeof jwk.x !== 'string') throw notAKey;
  const privateJwk: JsonWebKey = { kty: 'OKP', crv: 'Ed25519', d: jwk.d, x: jwk.x };
  let publicX: unknown;
  // Node's error text can quote the key, so it never travels.
  try { publicX = createPublicKey(createPrivateKey({ key: privateJwk, format: 'jwk' })).export({ format: 'jwk' }).x; }
  catch { throw notAKey; }
  if (publicX !== jwk.x) throw notAKey;
  if (jwk.kid !== thumbprint(jwk.x)) {
    throw new RegistryConfigError("REGISTRY_SERVER_KEYRING holds a key whose kid is not the key's RFC 7638 thumbprint.");
  }
  return { kid: jwk.kid, privateJwk };
}

function parseKeyring(raw: string): RegistryConfig['keys'] {
  const bad = new RegistryConfigError('REGISTRY_SERVER_KEYRING must be a JSON array of one or two Ed25519 private JWKs.');
  let parsed: unknown;
  // A JSON parse error quotes the text it failed on.
  try { parsed = JSON.parse(raw); } catch { throw bad; }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 2) throw bad;
  const keys = parsed.map(parseKey);
  if (keys.length === 2 && keys[0].kid === keys[1].kid) {
    throw new RegistryConfigError('REGISTRY_SERVER_KEYRING holds the same key twice.');
  }
  return keys;
}

/** Freezes the settings all the way down: the keyring holds private keys, and the answer of {@link activeRegistryConfig} is one object every caller shares (#9316). */
function deepFreeze<T extends object>(value: T): T {
  for (const inner of Object.values(value)) if (typeof inner === 'object' && inner !== null) deepFreeze(inner);
  return Object.freeze(value);
}

/** null = island (all three unset). Throws {@link RegistryConfigError} when only some are set or a value is malformed. */
export function readRegistryConfig(env: NodeJS.ProcessEnv = process.env): RegistryConfig | null {
  const [url, serverId, keyring] = NAMES.map((name) => env[name]?.trim() ?? '');
  if (!url && !serverId && !keyring) return null;
  const missing = NAMES.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new RegistryConfigError(`The registry settings are all set or all unset; not set: ${missing.join(', ')}.`);
  }
  if (!SERVER_ID.test(serverId)) {
    throw new RegistryConfigError(
      'REGISTRY_SERVER_ID must be 1 to 32 lower-case letters, digits or hyphens, with no hyphen at either end.',
    );
  }
  return { url: parseUrl(url, env.NODE_ENV === 'production'), serverId, keys: parseKeyring(keyring) };
}

/** What this server does with an identity the registry suspended: refuse its new sign-ins, or ignore the suspension (amalit-server#8929). */
export type RegistrySuspensionPolicy = 'block' | 'ignore';

/**
 * `REGISTRY_SUSPENSION_POLICY`: `block` (the default) or `ignore`. Read on every use. **Choice (not in the plan):** the name and the
 * default; the plan says Amalit-run servers refuse new sign-ins and self-hosters may ignore it. A value that is neither answers `block`
 * (the refusing side); {@link assertProductionRegistryConfig} refuses to boot production on one.
 */
export function registrySuspensionPolicy(env: NodeJS.ProcessEnv = process.env): RegistrySuspensionPolicy {
  return env.REGISTRY_SUSPENSION_POLICY?.trim().toLowerCase() === 'ignore' ? 'ignore' : 'block';
}

/** The policy value as written, when it is set and is neither `block` nor `ignore`. */
function badPolicyValue(env: NodeJS.ProcessEnv): boolean {
  const raw = env.REGISTRY_SUSPENSION_POLICY?.trim().toLowerCase();
  return !!raw && raw !== 'block' && raw !== 'ignore';
}

/**
 * The settings as a running server acts on them. Production throws what {@link readRegistryConfig} throws; elsewhere a
 * half-set or malformed configuration is an island.
 */
export function activeRegistryConfig(env: NodeJS.ProcessEnv = process.env): RegistryConfig | null {
  // #9288: the keyring is JSON and up to two Ed25519 derivations; the settings are read on every use, so the answer is kept
  // only while the raw values it came from stand. Whatever changes any of them (NODE_ENV too: it decides what the URL
  // allows) is parsed anew; a refusal or an island is never kept.
  const inputs = [...NAMES.map((name) => env[name]?.trim() ?? ''), env.NODE_ENV ?? ''];
  if (memo && memo.inputs.every((value, i) => value === inputs[i])) return memo.config;
  try {
    const read = readRegistryConfig(env);
    // Frozen: one shared object holds the private keys, and a caller that changed it would change every later answer (#9316).
    const config = read ? deepFreeze(read) : null;
    memo = config ? { inputs, config } : null;
    return config;
  } catch (error) {
    memo = null;
    if (env.NODE_ENV !== 'production' && error instanceof RegistryConfigError) return null;
    throw error;
  }
}

let memo: { inputs: string[]; config: RegistryConfig } | null = null;

/** Production: throws on a half-set or malformed configuration. Elsewhere: warns and the server runs as an island. */
export function assertProductionRegistryConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (badPolicyValue(env)) {
    const message = 'REGISTRY_SUSPENSION_POLICY must be block or ignore.';
    if (env.NODE_ENV === 'production') throw new RegistryConfigError(message);
    console.warn(`registry.config_ignored: ${message} It is read as block.`);
  }
  try {
    readRegistryConfig(env);
  } catch (error) {
    if (env.NODE_ENV === 'production' || !(error instanceof RegistryConfigError)) throw error;
    console.warn(`registry.config_ignored: ${error.message} This server runs as an island.`);
  }
}
