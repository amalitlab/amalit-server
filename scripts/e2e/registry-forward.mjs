// amalit-server#10168 (registry mode): `REGISTRY_URL` outside production may be plain http only for `localhost`, so each server of a registry-mode stack reaches
// the stack's registry through this forwarder on its own 127.0.0.1 (no change to what the server accepts). Started by supervise.mjs only when
// E2E_REGISTRY_FORWARD=<host>:<port> is set; the target must be a single-label service name of the stack's network or loopback.
import { pathToFileURL } from 'node:url';
import { createForwarder } from './forwarder.mjs';

export function parseTarget(value) {
  const match = /^([a-z][a-z0-9-]*|127\.0\.0\.1|localhost):([1-9][0-9]{1,4})$/.exec(value ?? '');
  if (!match) throw new Error('E2E_REGISTRY_FORWARD must be <single-label service name or loopback>:<port>');
  return { hostname: match[1], port: Number(match[2]) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { hostname, port } = parseTarget(process.env.E2E_REGISTRY_FORWARD);
  createForwarder(hostname, port).listen(Number(process.env.E2E_REGISTRY_FORWARD_PORT ?? 4300), '127.0.0.1');
}
