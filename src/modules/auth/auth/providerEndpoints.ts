/**
 * amalit-server#10168: the addresses of the three sign-in providers (Google, GitHub, Apple), and the ONE way a test stack may point them at a stand-in.
 *
 * The default of every address is the literal real one, in the provider's own file. A stand-in is honoured only when BOTH hold:
 *   - `NODE_ENV` is not `production`, and
 *   - `E2E_IDENTITY_PROVIDER_STUB` is exactly `1` AND `E2E_IDENTITY_PROVIDER_STUB_URL` is a valid stand-in address (see {@link stubBase}).
 * A production boot REFUSES either variable being set ({@link assertNoIdentityProviderStub}, called next to the other boot assertions), so a
 * value that reaches a production server stops the boot and never redirects a real sign-in. Outside production, one variable without the other,
 * or a bad address, is ignored with a loud log and the real address is used. The stand-in keeps every check the real provider's answer goes
 * through (issuer, audience, signature against the key set the stand-in serves): only WHERE the server asks changes.
 */
export const STUB_FLAG = 'E2E_IDENTITY_PROVIDER_STUB';
export const STUB_URL = 'E2E_IDENTITY_PROVIDER_STUB_URL';

export type IdentityProvider = 'google' | 'github' | 'apple';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** A stand-in address: `http`, no credentials, no query, and a host that is loopback or a single-label name (a container's service name). */
export function stubBase(raw: string | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK.has(host) && (host.includes('.') || host.includes(':') || !/^[a-z][a-z0-9-]*$/.test(host))) return null;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

let warned = false;
const warnOnce = (message: string): void => {
  if (warned) return;
  warned = true;
  console.warn(`identity.provider_stub: ${message}`);
};
/** Test seam: forget that the warning was given. */
export function resetProviderStubWarning(): void { warned = false; }

/**
 * The stand-in's base address, or null when none applies. Read on every use (the environment is the only state).
 * Never non-null under `NODE_ENV=production`.
 */
export function activeStubBase(env: NodeJS.ProcessEnv = process.env): string | null {
  const flag = env[STUB_FLAG]?.trim();
  const url = env[STUB_URL]?.trim();
  if (!flag && !url) return null;
  if (env.NODE_ENV === 'production') return null;
  const base = flag === '1' ? stubBase(url) : null;
  if (!base) {
    warnOnce(`${STUB_FLAG} and ${STUB_URL} must both be set, the flag to 1 and the address a loopback or single-label http address. They are ignored: the real provider addresses are used.`);
    return null;
  }
  warnOnce(`ACTIVE: sign-in providers are redirected to ${base}. This is a test stack; a production server refuses to boot with this set.`);
  return base;
}

/** `real` unless a stand-in applies; then `<base>/<provider><path>`, where `path` is the real address's path. */
export function providerUrl(provider: IdentityProvider, real: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = activeStubBase(env);
  if (!base) return real;
  const path = new URL(real).pathname;
  return `${base}/${provider}${path === '/' ? '' : path}`;
}

/** Production boot: refuses a server that has either variable set, whatever its value. Elsewhere it does nothing. */
export function assertNoIdentityProviderStub(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const set = [STUB_FLAG, STUB_URL].filter((name) => (env[name] ?? '') !== '');
  if (set.length) throw new Error(`Production refuses to boot with ${set.join(' and ')} set: they redirect the sign-in providers and exist for a disposable test stack only.`);
}
