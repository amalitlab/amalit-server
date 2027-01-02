#!/bin/sh
# amalit-server#10168 (registry mode): runs ONCE inside the registry image (built from E2E_REGISTRY_SRC), before the registry and the servers start.
# Makes every key of the stack (the registry's software signer, the keys of servers A and B, a throwaway Apple key) into /keys, applies the registry's
# migrations, adds its first key, and adds, approves and lists the two servers. Every key is made here, for this run, and is never read from the host.
# TEST ONLY: NODE_ENV=development and the software signer; the registry refuses both in production.
set -eu
cd /app
mkdir -p /keys
node --input-type=module <<'JS'
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { generateServerKeyPair } from '@amalit/registry-client';
const write = (name, value) => writeFileSync(`/keys/${name}`, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o644 });
write('signer.jwk', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }));
for (const id of ['a', 'b']) {
  const pair = await generateServerKeyPair();
  write(`${id}.keyring`, [{ kid: pair.kid, ...pair.privateJwk }]);
  write(`${id}.pub.jwk`, pair.publicJwk);
}
write('apple.pem', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
JS
export SOFTWARE_SIGNER_JWK="$(cat /keys/signer.jwk)"
pnpm prisma generate
pnpm prisma migrate deploy
pnpm admin:registry-key-add --software --actor stack
add() { # id name url prefix
  pnpm -s admin:server-add --id "$1" --name "$2" --url "$3" --region us --prefix-code "$4" --push-url "$3/fed/push" --public-jwk "/keys/${1#stack-}.pub.jwk" --actor stack
  pnpm -s admin:server-approve --id "$1" --actor stack
  pnpm -s admin:server-set --id "$1" --listed true --actor stack
}
add stack-a "Stack A" http://app:4100 sta
add stack-b "Stack B" http://app-b:4100 stb
echo 'registry-init: done'
