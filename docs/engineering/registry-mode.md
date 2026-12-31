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

Clients tell the two apart by `GET /capabilities`: in registry mode its list holds the token `registry` (amalit-server#8928);
on an island the token is absent and the list is unchanged. The token says only that the server is in registry mode, not
whether the registry currently counts it as joined, suspended or revoked; answering it calls no registry.

## Reserved words

On an island the server's own list of reserved root names applies (`RESERVED_ROOT_NAMES` in
`src/modules/auth/lib/principal/mintPrincipal.ts`). In registry mode the registry's list decides: the local words are not
applied, and a word the registry reserves is refused by the claim as taken. The exceptions are the five roots that are URN
grammar, `ama`, `hrn`, `urn`, `platform` and `server`: the server refuses them in both modes, whatever the registry's list
says (`isLocallyReservedRoot`, amalit-server#8928). `tmp-` roots stay refused in both modes. `staging` is on the local list
because an object-store key begins with the root name; if the registry's operator ever frees it, a joined server can mint a
`staging` root and that collision comes back.

A server must not join a registry before amalit-server#8925 and #8926 are live on it: until then some places take a name
without asking the registry (creating or renaming an organization, changing a handle, and six of the places that create a
user), and there the registry's reserved words are not checked.

## The three settings

All set or all unset; production refuses to boot otherwise.

| Variable | What it holds |
|---|---|
| `REGISTRY_URL` | The registry's address (`https`, no path) |
| `REGISTRY_SERVER_ID` | This server's id there: 1 to 32 lower-case letters, digits or hyphens, no hyphen at either end |
| `REGISTRY_SERVER_KEYRING` | A JSON array of one or two Ed25519 private JWKs with their `kid`; the first signs. A secret |

One more setting is optional: `REGISTRY_SUSPENSION_POLICY` (`block`, the default, or `ignore`), which says what this
server does with an identity the registry suspended (see "Suspensions" below).

## Joining

1. `pnpm admin:registry-key new`. Keep the private key as the keyring's one entry: `[<private JWK>]`.
2. Send Amalit the server id you want, the server's address, the address the registry may push to, and the **public**
   key. The push address is this server's own address plus `/fed/push` (for example `https://api.example.org/fed/push`).
3. Amalit adds and approves the server by hand. Then set the three variables and restart.

## Changing the key

A change retires the old key. Only the registry's operator revokes a key.

1. Make a key: `pnpm admin:registry-key new`.
2. Put it **second** in the keyring and restart.
3. `pnpm admin:registry-key add` registers it, signed with the first key.
4. Move it **first** in the keyring and restart.
5. `pnpm admin:registry-key retire --kid <old kid>`, then drop the old key from the keyring.

## Suspensions

The registry suspends an identity (S10 is the way a server asks for one). Every joined server learns of it:

- **The push.** The registry posts `{ "changes": [<token>, ...] }` (1 to 100 signed change tokens) to `POST /fed/push`, and
  retries until it gets a 204. The tokens' signatures are the only authentication: no session, no cookie. The route is
  limited to 120 calls a minute per client address, answers 404 on an island, and answers the same 204 whether this server
  holds the identity or not. A push is applied only on a copy of the registry's directory at most 5 minutes old (an older
  copy is fetched first; if the fetch fails the answer is 503 and nothing is applied). A token that does not verify makes the
  whole push a 401 and moves no cursor.
- **The cursor and the pull.** One cursor records the last change applied. A push that skips a number, a boot, and 15
  minutes without word from the registry each make the server pull the feed from the cursor and apply every change in order.
  The directory copy is refreshed at boot and every 4 minutes.
- **What it stores.** One flag on the account (`users.registry_suspended_at`), a flag on a pending link of the same id,
  and the cursor. Nothing is deleted and no session ends (what the flag refuses while it is set is below).
- **`REGISTRY_SUSPENSION_POLICY`.** With `block` (the default), a suspension stops every sign-in and every credential of the
  person on this server (amalit-server#9623, decided by Holger as QAQS, answer a, 2026-12-30); the scheduled runs and
  webhooks of an App they own are not stopped yet (see "Not stopped yet" below):
  - **A new sign-in** is refused. The person sees `ACCOUNT_SUSPENDED` only after proving the sign-in (a link, a provider's
    callback, a passkey), never when asking for a link.
  - **Every credential that already exists** is refused from the next request on, with HTTP 403 and the code
    `ACCOUNT_SUSPENDED`, on `/graphql` (a GraphQL error), `/mcp` and the HTTP routes. That covers an MCP connection that is
    already open. The credentials are:
    - the sign-in session: the bearer token, and the cookie of the server's own pages (the OAuth consent page);
    - the person's API keys, including one a connected client got through OAuth;
    - a worker session's credential, judged on its holder;
    - the key of an App the person owns themselves.
  - **An admin acting as someone else** is refused on the admin's own suspension.
  - **Pending work gives nothing.** An OAuth code a client got before the suspension gives no key during it. A mailbox
    connection started before it is refused at its callback (`not_authorized`).
  - **What keeps working:** the keys of an organization's Apps, even one a suspended person made; everything other people
    do; and an admin acting as a suspended person, so support can still help them.
  - **Only a valid credential is told.** A wrong, ended or revoked credential gets the answer it gets today.
  - **Nothing is ended, revoked or deleted.** The same session, key and connection work again on the request after the
    lift arrives. A refused key is not stamped as used.
  - **Signing out keeps working.** It is local to the client: the CLI's `amalit auth logout` deletes its stored key, and
    the portal drops its token.
  - **The lift always arrives.** The push and the pull present no person's credential, so they are never refused.
  - **Cost:** each check reads the flag on the user row its credential's check already reads, so a sign-in session, an API
    key, a worker credential, an impersonation and an organization App's key cost no extra query. The key of a
    person-owned App costs one query, its owner's row, and only on a registry server set to `block`.

  A suspended account is not merged (`MERGE_ACCOUNT_SUSPENDED`). With `ignore`, a suspension blocks nothing here.
  **`ignore` costs this:** a merge on a server set to `ignore` is not refused, and the merged-away account's suspension mark is
  lost with that account, so it stays missing even if the server later switches to `block`.
  **Not stopped yet:** scheduled runs and webhooks of an App a suspended person owns keep running until Holger answers
  QAQU. A suspended person cannot delete their own account (every credential is refused); support does it on request.
- **When the server's only admin is suspended.** Every credential of theirs is refused, so no admin can act until the lift.
  To recover, set `REGISTRY_SUSPENSION_POLICY=ignore` and restart the server. The suspension then blocks nothing here, and
  the admin can work. Nothing was deleted, so nothing has to be restored. Set it back to `block` (or unset it) and restart
  once the matter is settled. While it is `ignore`, a merge of a suspended account is not refused (see "`ignore` costs
  this" above).
- **No registry call at sign-in.** A sign-in reads the local flag only. With the registry down it is accepted unless the
  account is flagged; after 15 minutes without word from the registry one line a minute,
  `auth.sign_in.suspension_check_skipped`, says the check ran on old word (it names no identity).

## When the registry cannot serve

The acts that need a name from the registry fail closed with `REGISTRY_UNAVAILABLE`; everything else works. When the
cause is this server's own state, key, clock or claim limit, the server writes one error line, `fed.registry.refused`
with the registry's code, at most once a minute.

## Open claims and a stuck claim

A sign-up or rename that was not reported to the registry leaves a row in `registry_claims`. The job `reportOpenClaims` (at boot
and every minute, one host at a time) reports it; past the registry's 15-minute window it claims the name again (a rename with its
previous receipt, so the identity id stays), or gives the account a new generated name when the name is taken, and tells the
person by mail. `pnpm admin:registry-claims` lists open and stuck claims (id, kind, age, attempts, stuck; no name, no token).

A claim is **stuck** when it was given up after 20 failed attempts, or when a rename was reported late, its new name is taken and its
old name is retired at the registry: the rename landed and only its answer was lost, so this server holds the name without a
receipt. The server writes `fed.claim.stuck` with the claim's id and kind. The registry has no call for this: pass the claim's
name (read it from `registry_claims.name` for that id) to the registry's operator, who re-issues the receipt by hand.
