// Disposable E2E capability-tool stand-in. No database or Hadron API access.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const providers = new Set(['gmail', 'google-cal', 'google-drive', 'ms-exchange']);
const MAX_BODY_BYTES = 16 * 1024;
const REFUSED_DRAIN_MS = 1000;

// Resolves null as soon as the body passes the byte limit. The stream is left
// flowing, so the rest is read and discarded.
const readBody = req => new Promise((resolve, reject) => {
  const chunks = [];
  let bytes = 0;
  const onEnd = () => resolve(Buffer.concat(chunks).toString('utf8'));
  const onData = chunk => {
    bytes += chunk.length;
    if (bytes <= MAX_BODY_BYTES) return chunks.push(chunk);
    req.off('data', onData);
    req.off('end', onEnd);
    chunks.length = 0;
    resolve(null);
  };
  req.on('data', onData);
  req.once('end', onEnd);
  req.once('error', reject);
});

// The 413 is complete at once, but the connection closes only after the drain
// time: closing on unread data resets it, and the sender can lose the answer.
function refuseTooLarge(res) {
  const body = JSON.stringify({ error: 'too large' });
  res.writeHead(413, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.write(body);
  const timer = setTimeout(() => res.end(), REFUSED_DRAIN_MS);
  res.once('close', () => clearTimeout(timer));
}

// `newId` is the test seam: a test passes one that throws to produce an internal fault.
export function createProviderMock({ newId = randomUUID } = {}) {
  const codes = new Map();
  const connections = new Map();
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  return http.createServer(async (req, res) => {
    try {
      const body = await readBody(req);
      if (body === null) return refuseTooLarge(res);
      let input;
      let path;
      let pathname;
      try {
        // `?? {}`: a JSON `null` has no fields to read.
        input = (body ? JSON.parse(body) : {}) ?? {};
        pathname = new URL(req.url, 'http://mock').pathname;
        path = pathname.split('/').filter(Boolean);
      } catch {
        return json(res, 400, { error: 'invalid request' });
      }
      if (req.method === 'GET' && pathname === '/__test/ready') return json(res, 200, { ready: true });
      if (req.method === 'POST' && path.join('/') === '__test/issue') {
        if (!providers.has(input.provider)) return json(res, 400, { error: 'unknown provider' });
        const code = `mock-code-${newId()}`;
        codes.set(code, { provider: input.provider, fail: input.fail === true });
        return json(res, 200, { code });
      }
      const [provider, resource, id, action] = path;
      if (!providers.has(provider)) return json(res, 404, { error: 'unknown provider' });
      if (req.method === 'POST' && resource === 'connections' && path.length === 2) {
        const issued = codes.get(input.code);
        if (!issued || issued.provider !== provider || issued.fail) return json(res, 400, { error: 'invalid code' });
        codes.delete(input.code);
        const identity = { id: `mock-${newId()}`, provider, mailboxEmail: `${provider}@e2e.test`, displayName: 'E2E mock', status: 'active' };
        connections.set(identity.id, provider);
        return json(res, 200, identity);
      }
      if (resource === 'connections' && connections.get(id) === provider) {
        if (req.method === 'POST' && action === 'subscriptions' && path.length === 4) return json(res, 200, { id: `mock-sub-${newId()}` });
        if (req.method === 'DELETE' && path.length === 3) { connections.delete(id); res.writeHead(204); return res.end(); }
      }
      return json(res, 404, { error: 'not found' });
    } catch (error) {
      // Anything else is the mock's own fault. The log has the error; the response carries no error text.
      console.error('provider mock: internal error', error);
      return json(res, 500, { error: 'internal error' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createProviderMock().listen(8080, '0.0.0.0');
}
