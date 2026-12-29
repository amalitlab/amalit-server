# Registry mode

## When to switch it on

**Not on a real server yet.** With only this first slice (amalit-server#8921), the three settings make the server
answer "registry" while sign-ups, organization creation and renames still claim nothing at the registry. Do not set
them on a real server before the slices S2a to S4 and S6 of amalitlab/amalit-registry#1 are deployed and S6's
preflight is clean.

## An island

A name registry is a separate service that makes a user handle or an organization's URN slug unique across all the
servers that joined it. A server that has not joined is an **island**: the three settings below are unset, it makes no
registry call, and it behaves as it did before there was a registry.

The **memory-only server** has no registry support. It refuses a half-set configuration as the full server does; with all
three set it boots, warns `registry.config_ignored` and stays an island.

## The three settings

All set or all unset; production refuses to boot otherwise.

| Variable | What it holds |
|---|---|
| `REGISTRY_URL` | The registry's address (`https`, no path) |
| `REGISTRY_SERVER_ID` | This server's id there: 1 to 32 lower-case letters, digits or hyphens, no hyphen at either end |
| `REGISTRY_SERVER_KEYRING` | A JSON array of one or two Ed25519 private JWKs with their `kid`; the first signs. A secret |

## Joining

1. `pnpm admin:registry-key new`. Keep the private key as the keyring's one entry: `[<private JWK>]`.
2. Send Amalit the server id you want, the server's address, the address the registry may push to, and the **public**
   key.
3. Amalit adds and approves the server by hand. Then set the three variables and restart.

## Changing the key

A change retires the old key. Only the registry's operator revokes a key.

1. Make a key: `pnpm admin:registry-key new`.
2. Put it **second** in the keyring and restart.
3. `pnpm admin:registry-key add` registers it, signed with the first key.
4. Move it **first** in the keyring and restart.
5. `pnpm admin:registry-key retire --kid <old kid>`, then drop the old key from the keyring.

## When the registry cannot serve

The acts that need a name from the registry fail closed with `REGISTRY_UNAVAILABLE`; everything else works. When the
cause is this server's own state, key, clock or claim limit, the server writes one error line, `fed.registry.refused`
with the registry's code, at most once a minute.
