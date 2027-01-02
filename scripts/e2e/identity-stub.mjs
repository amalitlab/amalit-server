// amalit-server#10168: a disposable stand-in for the Google, GitHub and Apple SIGN-IN endpoints of a test stack. No dependency, no database, no
// real credential: the ID tokens are signed with a throwaway P-256 key made at start and never stored, and the key set the stand-in serves is that key.
// The server reaches it only when it runs with E2E_IDENTITY_PROVIDER_STUB=1 and E2E_IDENTITY_PROVIDER_STUB_URL (src/modules/auth/auth/providerEndpoints.ts),
// which a production boot refuses. Paths follow the real providers' under `/google`, `/github`, `/apple`.
//
// Who the person is at the provider: `POST /__stub/identity {provider, sub, email, name?, emailVerified?}` sets the identity the NEXT authorization of that
// provider is bound to (default: one fixed identity per provider). `GET /__stub/log` lists every call the stand-in answered; `POST /__stub/reset` clears it.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MAX_BODY = 16 * 1024;
const b64 = (x) => Buffer.from(x).toString('base64url');
const DEFAULTS = {
  google: { sub: 'stub-google-1', email: 'ada.google@example.test', name: 'Ada Google', emailVerified: true },
  github: { sub: '1001', email: 'ada.github@example.test', name: 'Ada Github', emailVerified: true },
  apple: { sub: 'stub-apple-1.0001', email: 'ada.apple@example.test', name: 'Ada Apple', emailVerified: true },
};
const ISSUER = { google: 'https://accounts.google.com', apple: 'https://appleid.apple.com' };

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { req.destroy(); reject(new Error('too large')); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function createIdentityStub({ now = () => Date.now() } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const kid = crypto.randomBytes(8).toString('hex');
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' }] };
  const identities = { ...DEFAULTS };
  const codes = new Map(); // code -> { provider, identity, nonce }
  const tokens = new Map(); // github access token -> identity
  const log = [];
  const sign = (claims) => {
    const head = b64(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' })), body = b64(JSON.stringify(claims));
    const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `${head}.${body}.${sig.toString('base64url')}`;
  };
  const idToken = (provider, entry, clientId) => {
    const iat = Math.floor(now() / 1000);
    return sign({
      iss: ISSUER[provider], aud: clientId, sub: entry.identity.sub, iat, exp: iat + 600, nonce: entry.nonce,
      email: entry.identity.email, email_verified: entry.identity.emailVerified, name: entry.identity.name, auth_time: iat,
    });
  };
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const note = (provider, what) => log.push({ provider, call: what });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://stub');
      const path = url.pathname;
      const body = req.method === 'POST' ? await readBody(req) : '';
      const form = () => new URLSearchParams(body);

      if (path === '/__stub/log') return json(res, 200, log);
      if (path === '/__stub/reset' && req.method === 'POST') { log.length = 0; codes.clear(); tokens.clear(); Object.assign(identities, DEFAULTS); return json(res, 200, { ok: true }); }
      if (path === '/__stub/identity' && req.method === 'POST') {
        const input = JSON.parse(body || '{}');
        if (!DEFAULTS[input.provider] || typeof input.sub !== 'string' || !input.sub) return json(res, 400, { error: 'provider and sub are required' });
        identities[input.provider] = { sub: input.sub, email: input.email ?? null, name: input.name ?? null, emailVerified: input.emailVerified !== false };
        return json(res, 200, { ok: true });
      }

      // The authorize step: a browser visit. Google and GitHub redirect with a code; Apple answers an auto-submitting form (response_mode=form_post).
      const authorize = { '/google/o/oauth2/v2/auth': 'google', '/github/login/oauth/authorize': 'github', '/apple/auth/authorize': 'apple' }[path];
      if (authorize && req.method === 'GET') {
        const redirect = url.searchParams.get('redirect_uri');
        if (!redirect || !/^https?:\/\//.test(redirect)) return json(res, 400, { error: 'redirect_uri is required' });
        const code = crypto.randomBytes(16).toString('hex');
        codes.set(code, { provider: authorize, identity: { ...identities[authorize] }, nonce: url.searchParams.get('nonce') });
        note(authorize, 'authorize');
        const state = url.searchParams.get('state') ?? '';
        if (authorize === 'apple') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(`<!doctype html><form method="post" action="${esc(redirect)}"><input type="hidden" name="code" value="${esc(code)}"><input type="hidden" name="state" value="${esc(state)}"><noscript><button>Continue</button></noscript></form><script>document.forms[0].submit()</script>`);
        }
        const back = new URL(redirect); back.searchParams.set('code', code); back.searchParams.set('state', state);
        res.writeHead(302, { location: back.toString(), 'cache-control': 'no-store' });
        return res.end();
      }

      if (req.method === 'POST' && (path === '/google/token' || path === '/apple/auth/token')) {
        const provider = path.startsWith('/google') ? 'google' : 'apple';
        const f = form(); const entry = codes.get(f.get('code') ?? '');
        note(provider, 'token');
        if (!entry || entry.provider !== provider) return json(res, 400, { error: 'invalid_grant' });
        codes.delete(f.get('code')); // one use
        return json(res, 200, { access_token: 'stub-access', token_type: 'Bearer', expires_in: 600, id_token: idToken(provider, entry, f.get('client_id') ?? '') });
      }
      if (req.method === 'GET' && path === '/google/oauth2/v3/certs') { note('google', 'certs'); return json(res, 200, jwks); }
      if (req.method === 'GET' && path === '/apple/auth/keys') { note('apple', 'keys'); return json(res, 200, jwks); }

      if (req.method === 'POST' && path === '/github/login/oauth/access_token') {
        const input = JSON.parse(body || '{}'); const entry = codes.get(input.code ?? '');
        note('github', 'access_token');
        if (!entry || entry.provider !== 'github') return json(res, 200, { error: 'bad_verification_code' });
        codes.delete(input.code);
        const token = `gho_stub_${crypto.randomBytes(12).toString('hex')}`; tokens.set(token, entry.identity);
        return json(res, 200, { access_token: token, token_type: 'bearer', scope: '' });
      }
      if (req.method === 'GET' && (path === '/github/user' || path === '/github/user/orgs')) {
        const identity = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
        note('github', path.endsWith('orgs') ? 'user/orgs' : 'user');
        if (!identity) return json(res, 401, { message: 'Bad credentials' });
        if (path.endsWith('orgs')) return json(res, 200, []);
        return json(res, 200, { id: Number(identity.sub), login: `stub-${identity.sub}`, name: identity.name, email: identity.email, avatar_url: null });
      }
      return json(res, 404, { error: 'not found' });
    } catch (error) {
      console.error('identity stub: internal error', error);
      return json(res, 500, { error: 'internal error' });
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createIdentityStub().listen(Number(process.env.PORT ?? 8090), process.env.HOST ?? '0.0.0.0');
}
