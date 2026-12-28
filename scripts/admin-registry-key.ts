/**
 * amalit-server#8921 — this server's key at the name registry. docs/engineering/registry-mode.md gives the order.
 *
 *   pnpm admin:registry-key new                  # print a new key pair; stores nothing, calls nothing
 *   pnpm admin:registry-key add                  # register the keyring's SECOND key, signed with the first
 *   pnpm admin:registry-key retire --kid <kid>   # retire a key at the registry (never revokes)
 *
 * `add` and `retire` read the three REGISTRY_* settings. It touches no database.
 */
import { pathToFileURL } from 'node:url';
import { generateServerKeyPair, RegistryClient, RegistryClientError } from '@amalit/registry-client';
import { readRegistryConfig } from '../src/modules/fed/lib/registryConfig.js';

const USAGE = 'Usage: pnpm admin:registry-key new | add | retire --kid <kid>';

export interface RegistryKeyDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  out?: (line: string) => void;
}

/** Answers the process's exit code. */
export async function runRegistryKeyCommand(argv: readonly string[], deps: RegistryKeyDeps = {}): Promise<number> {
  const { env = process.env, out = (line: string) => console.log(line) } = deps;
  const [command, ...rest] = argv;

  if (command === 'new' && rest.length === 0) {
    const { publicJwk, privateJwk, kid } = await generateServerKeyPair();
    out('Public key, to send to Amalit:');
    out(JSON.stringify({ ...publicJwk, kid }));
    out('Private key, one entry of REGISTRY_SERVER_KEYRING (a secret: keep it nowhere else):');
    out(JSON.stringify({ ...privateJwk, kid }));
    return 0;
  }

  const retireKid = command === 'retire' && rest.length === 2 && rest[0] === '--kid' ? rest[1] : null;
  if (!(command === 'add' && rest.length === 0) && !retireKid) {
    out(USAGE);
    return 2;
  }

  try {
    const config = readRegistryConfig(env);
    if (!config) {
      out('The REGISTRY_* settings are unset: this server has joined no registry.');
      return 1;
    }
    const client = new RegistryClient({
      registryUrl: config.url,
      serverId: config.serverId,
      key: config.keys[0],
      fetch: deps.fetch,
      allowInsecureHttp: config.url.startsWith('http:'),
    });
    // With a second key in the keyring the change is under way: retiring the signing one would leave nothing to sign with.
    if (retireKid && config.keys.length > 1 && retireKid === config.keys[0].kid) {
      out('That key is first in REGISTRY_SERVER_KEYRING, so it signs. Move the new key first, restart, then retire.');
      return 1;
    }
    if (retireKid) {
      await client.retireKey(retireKid);
      out(`Retired ${retireKid}. Now drop it from REGISTRY_SERVER_KEYRING.`);
      return 0;
    }
    const second = config.keys[1];
    if (!second) {
      out('REGISTRY_SERVER_KEYRING holds one key. Put the new key second in it, then run add.');
      return 1;
    }
    const { kty, crv, x } = second.privateJwk;
    const { kid } = await client.addKey({ kty, crv, x });
    out(`Added ${kid}. Now move it first in REGISTRY_SERVER_KEYRING and restart.`);
    return 0;
  } catch (error) {
    // The registry's refusal is its code; a settings error names the variable only.
    if (error instanceof RegistryClientError) out(error.code);
    else out(error instanceof Error ? error.message : 'The command failed.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The servers load `.env` at their entry; this script has its own.
  await import('dotenv/config');
  process.exitCode = await runRegistryKeyCommand(process.argv.slice(2));
}
