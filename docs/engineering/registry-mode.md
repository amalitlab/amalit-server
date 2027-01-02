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

## Joining with existing accounts

A server that already has users and organizations brings their names into the registry once, with three scripts (amalit-server#8930, S6). The order
matters; each step only runs after the one before it:

1. **Amalit imports the retired names of hadronmemory.com** (registry R11) and approves **this** server alone. Only then is any other server approved.
   (The operator of the first server exports its `principals` rows with `status = 'released'`, one name per line. A later server's released names are **not**
   imported into the registry: the plan does not do it, so a name this server released before it joined may be free there.)
2. **Preflight**: `pnpm admin:registry-preflight [--json]`. `names/check` is a signed route for a *joined* server, so the preflight can run only once Amalit has
   approved the server; a name is therefore changed **before it is registered** (before the backfill claims anything, and before Amalit lists the server or approves
   another), not before the server joins. It is read-only on both sides (it asks the registry only `names/check`, at most 20 calls a minute and 100 names a
   call), prints the names to your terminal and writes them to no log. It lists every active principal, and every live user and organization with no principal
   row yet, whose name the registry holds (`active`), has retired or reserved (`taken`) or refuses (`invalid`), and every name that starts with `tmp-` (the
   registry refuses all of them); it counts what is still to claim, how many already have a receipt and **the claim limit to ask Amalit for** (the names to
   claim and a tenth more). Users whose stored handle is not URN-legal are noted: they get a generated handle. Exit code 1 when a name would be refused.
3. **Fix each refused name locally**: `pnpm admin:registry-rename-root --principal <id> [--to <name>]`, or `--user <id>` / `--org <id>` for an account the
   preflight lists with no principal row. It renames the owner's root **locally only** (it reserves, confirms and reports nothing) to `--to` or to a generated
   name, and the person is told their new handle by email (an organization's owners with an address; with no address nothing is sent). This is the one
   exception to "an administrator does not change someone's handle" (QJV, QAMM = operator, 2026-12-29), and it covers **only a name the preflight lists**: the
   script checks the current name again, the way the preflight does, and refuses a name that is not refused. It is refused once the principal has a receipt (then
   it is a normal rename, S4). Run the preflight again until it exits 0.
4. **Ask Amalit for the claim limit** the preflight printed (the registry's operator raises the daily limit for a migration; the default is 1,000).
5. **Backfill**: `pnpm admin:registry-backfill [--limit <n>] [--dry-run]`. Run it at a quiet hour: **every claim holds a transaction open across one HTTP call**,
   one at a time (nothing is parallel), at most 100 claims a minute. It refuses on an island and while the preflight still lists a refusal (there is no `--force`).
   It gives each live user and each live organization with no principal row one and claims it in the same step; it claims every other active principal that has
   no receipt and no open claim; an open claim is only reported. App users are claimed as they are. `released` and `reserved` principals are not claimed.
   **The order is random**: each run shuffles everything still to claim, because the registry sees the order of the claims and must never learn when a name was
   taken (the identity id an account gets is new and random too). It stops cleanly with the number left when the registry's day claim limit is reached (ask the
   operator to raise it, or run it again tomorrow) and when the registry cannot be reached; it skips a name taken since the preflight and lists it at the end.
   Exit codes: 0 done or stopped at `--limit`; 1 a name was skipped; 2 refused, or stopped at the registry's limit or because it is down. `--dry-run` calls nothing.
6. **It can stop and resume, and a second run claims nothing twice.** Run it again until it says nothing is left; then every active principal has a receipt and
   no live user or organization lacks a principal row (temporary handles aside: S5 is deferred, so there are none).

An account deleted after the server joined and before its name was claimed is not claimed: its principal is `released` by the deletion, it has no receipt, and
its name goes back to nobody (QAIV).

**What works meanwhile.** Between switching registry mode on and the end of the backfill, an existing account without a receipt works locally and gets no link
and no rename (S4 refuses it with `REGISTRY_CLAIM_OPEN`); new sign-ups claim as usual.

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
  webhooks of an App they own are not stopped, by decision (see "Not stopped, by decision" below):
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
  **Not stopped, by decision (QAQU, answer a, Holger, 2026-12-30):** scheduled runs and webhooks of an App a suspended person
  owns keep running. A suspension stops what the person does, not what their App does on a schedule. A suspended person cannot
  delete their own account (every credential is refused); support does it on request.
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

## Emergency procedures

**A reissue** follows an exposed registry signing key. The server needs nothing from its admin: the job `reissueWatch` runs every five
minutes and takes one step. While the registry takes them, it sends the receipts this server holds, the names of accounts it held and
deleted, and the names (only) of stored receipts whose holder server is revoked. After the registry's operator has judged, it asks for
the new receipts and stores each one that names the same account with this server as holder. The log lines are `fed.reissue.started`,
`fed.reissue.finished` (counts), `fed.reissue.mismatch` and `fed.reissue.receipt_invalid` (a user's principal id, never a name).

A receipt still signed with the old key when the registry closes the run is marked `lost` (`registry_receipts.reissue_status`). The
account keeps working here; it cannot be renamed or linked elsewhere. Ask Amalit.

**Do not roll the server back while a reissue is open.** A build from before amalit-server#10034 has no `reissueWatch`: it presents and collects
nothing, and a receipt not collected before the registry closes the run is `lost`. Roll forward again before the close.

Until the operator has judged, each run sends every held receipt again (100 per call, every five minutes).

While the stored receipt's key is neither `current` nor `verify_only`, a link answers `RECEIPT_REPLACED`. What to do depends on the
account's home. An account here whose home is another server: the person links it again from that server, once it has its new
receipt. An account whose home is this server: while the replacement runs, nothing (wait); where the receipt is `lost`, the person
asks this server's admin. A client tells the two apart by `homeServerState.holderIsThisServer`.

**A rehome** is a person's own request, when their home server has been revoked. They ask here, signed in within the last ten minutes
(`requestRehome`, at most 5 an hour per account and server process), and this server sends the registry the receipt and chain it stored. The registry's operator
decides; the job `rehomePoll` asks again every ten minutes for the requests that are waiting. Once issued, this server is the home:
the handle can be renamed and links are issued here. Nothing is sent for an account whose owner did not ask. A request the
registry answers as refused (a receipt it no longer counts as current included) is not asked again; the person asks again. The log lines are
`fed.rehome.requested` (no name, no id), `fed.rehome.mismatch` and `fed.rehome.unreadable` (a principal id).

## Use another server

A person with an account here can take it to another server of the registry (amalit-server#8931; plan A6, D-2026-12-25-003). This server
issues a **link**; the other server accepts it (a later slice). Issuing sends nothing to the registry: the registry is never told which
servers a person uses. The server records the target in `registry_link_targets` (it makes the account "linked" for a merge, see
`registrySourceUnlinked.ts`).

- `accountLinkOptions` (query, the signed-in person about themselves): `available`, a `reason` when it is false (`ISLAND`,
  `REGISTRY_CLAIM_OPEN`, `ACCOUNT_SUSPENDED`, `COPIES_STALE`, `RECEIPT_REPLACED`; the list grows, so a client reads an unknown reason as "not available"),
  the joined servers of the stored directory copy but this one (`servers(limit, offset)`, paged: 20 by default, at most 200), and the
  `proofs` the person may pick: `GOOGLE` and `GITHUB` when set, `APPLE` when set and `APPLE_TEAM_ID` is configured, `EMAIL` only for an
  address this server mailed a code to and saw confirmed (`email_code_verified_at`).
- `issueAccountLink(targetServer, proof)` (mutation): `targetServer` is a server id or an address the person typed (matched to the
  directory by id, or by address with the host lower-cased and no trailing slash). It needs a **fresh portal sign-in**: the ten minutes
  of cor:aut:020:03, the same gate as `deleteUser`. That is not the passkey confirmation of cor:aut:040:09. An API key, an App key and a
  session are refused (`FRESH_SIGN_IN_REQUIRED`). It answers `{ url, expiresAt }`; the URL is `<target address>/auth/link#<token>`.
- Refusals: `COPIES_STALE` (the directory copy is missing or older than 60 minutes: unlike other reads, a link is never issued on an
  old copy), `REGISTRY_CLAIM_OPEN` (no stored receipt, or a claim still open), `ACCOUNT_SUSPENDED`, `ISLAND` (no registry call is made),
  `LINK_TARGET_UNKNOWN` (not `joined`, this server, or not in the directory; one answer for all three), `BAD_USER_INPUT` (a proof the
  account was not offered), `LINK_INPUT_INVALID` (the registry client could not build a link from the stored receipt), `RATE_LIMITED` (at most 10 links an hour per account).
- **The hourly limit is in memory, per host** (`lib/linkRate.ts`): the shared limiter is an Express step before a route and its classes
  are a closed table. Several hosts allow up to 10 each; every link also needs a fresh sign-in.
- **The token** is a compact JWS signed with this server's first key, valid 300 seconds, accepted once by the server it names. It holds
  the receipt, the hops and one `bind` entry: a digest of the picked proof with the link's `jti`. It holds no address and no provider
  account id. For `APPLE` it names this server's developer team.
- **The link is a bearer credential.** It is returned in the response only (`Cache-Control: no-store`, which Apollo sets; pinned in `accountLink.test.ts` on a real Apollo response, with the log check), travels in
  the URL fragment, is not stored and is not written to a log, a table or an analytics event. A response logger or an error envelope
  must never record it (`internal-error-envelope-1789.md`).

## Delete my account (amalit-server#8936)

Deleting is **local**. It deletes the account on this server only, sends nothing to the registry, and the name stays `released` in
`principals` (nobody else is given it). There is no network-wide delete (D-2026-12-25-006, -010, -011). The server says only what it
knows: the servers **it** issued links to (`registry_link_targets`), which the person may never have used.

This is the reference wording the portal, the apps and the docs site copy (`src/modules/auth/lib/accountDeletionScope.ts`; do not promise
that another account is deleted):

- On the confirmation page, for one's own account: "This deletes your account on this server only. Accounts on other Amalit servers are
  not affected." Then: "Nobody else gets your name on this server." When it has linked servers, a row
  "You asked for a link from here to" with their addresses (the id for a server no longer in the directory copy) and "If you have an
  account on any of these servers, sign in there to delete it too."
- For an administrator deleting someone else's account: only "This deletes the account on this server only." No list: the list goes to the
  person, by mail.
- The mail after an administrator's deletion (the only mail; a self-deletion gets none) says "This deleted your account on <this server>
  only." and, when there are any, lists the servers with the same sentence. The list is kept encrypted in `user_deletion_notices`
  (`linked_servers_ciphertext`) until the mail is sent or the notice ends, and is cleared then.
- `accountDeletionScope` (query, the signed-in person, their own account): `thisServerOnly` (true in registry mode, false on an island) and
  `linkedServers(limit, offset)`, a page (20 by default, at most 200) of `{ id, url }`; `url` is null for a server no longer in the
  directory copy. A client that needs the whole list follows the pages. Empty on an island.
- **A client shows the scope before it deletes.** Not everyone sees the server's page: a person with no passkey deletes their own account in the
  `deleteUser` call itself (#9724), and so does a server where the passkey switches are off. They learn the scope only if the client shows it.
  The portal and the apps read `accountDeletionScope` (`thisServerOnly`, `linkedServers`) and show the scope and the linked servers **before** they
  call `deleteUser`, in the wording above.
- The mail names this server by its address (`BASE_URL`, else its id at the registry), never by the product's name, which is the same on every server.
- Island: the page, the mail and the API behave as before.
- The release reason `deletion` is recorded on the principal only when the account had a **stored receipt** (S2b's `hadReceipt`, read
  before the receipt is removed); an account deleted while its claim was still open carries none (#8927 point 3).

## Accepting a link

The other half of "Use another server": a person arrives here with `https://<this server>/auth/link#<token>` (amalit-server#8932, S8a,
the first of three parts; S8b takes the proof and creates the account, S8c the email proof). This part shows the page, checks the link
and asks the person to confirm. It creates no account and tells the registry nothing about one (D-2026-12-25-003).

- `GET /auth/link`: one page, the same for every request (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`, a content-security
  policy with a same-origin script, `/auth/link/link.js`). The script reads the token from the fragment, removes the fragment from the
  address at once (`history.replaceState`, before any request), keeps the token in this tab's `sessionStorage` for the provider round
  trip of S8b, and posts it to the start route. On an island the page says this server does not accept account links.
- `POST /auth/link/start` `{ "link" }` (`lib/acceptLinkStart.ts`), in this order: (1) an island refuses; (2) the token's shape is read
  without trusting it (the package's schemas; a receipt of kind `org` ends here); (3) the feed cursor, which the feed loop's boot pass has
  normally set already; (4) the **directory**: the stored copy when its last successful fetch is at most 10 seconds old, otherwise
  fetched, one fetch shared by the starts that need it at once (amalit-server#9908); no link is refused because of the window; (5)
  `verifyLink`, the package's eight checks, records the id as used (check 2); (6) once checks 1 to 6 have passed, and before the
  registry's **prefix query** (check 7, at most `prefix_length` characters of the id) leaves, the link's id is stored as **pending** in
  `registry_pending_links`, keyed by the verified identity id, so that a suspension from before the query is in its answer and one pushed
  after it flags the row. A link that fails checks 1 to 6 never writes one, so it cannot hold off a merge of the account; a row of the
  same id already there (another start of the link), or an insert that fails, refuses the link and sends no query; (7) a failed check
  removes the pending row this start wrote, never another start's, and logs one line, `fed.link.refused`, with the check number and the
  issuer's id; (8) this server's own names: a name held here by another account
  refuses (`LINK_HANDLE_TAKEN_HERE`, and an error line `fed.link.handle_taken_here` with the issuer, never the handle). A `released` name
  lets the person through only when its release reason is `deletion`. A rename's release refuses with its own line,
  `fed.link.handle_released_by_rename`. A release with no reason or a `displacement` refuses with `fed.link.handle_released_here`.
- Answers: 200 `{ ceremony, handle, issuer: { id, url }, proof, expiresAt }`; 400 `{ "error": { "code": "LINK_REFUSED" } }` (one code
  for every check: the person never learns which failed) or `LINK_HANDLE_TAKEN_HERE`; 503 `REGISTRY_UNAVAILABLE` (the directory fetch, the
  info read or the prefix query failed). Ten starts in 15 minutes per client address (429 `RATE_LIMITED`).
- `POST /auth/link/cancel` `{ "link", "ceremony" }`: removes the pending row when both hashes match; 204 always.
- **What the registry hears**: the directory fetch and one prefix query (and `GET /v1/info` once, if `prefix_length` is empty): never a
  name and never a whole id. A link that fails checks 1 to 6 sends only the directory fetch, and none when a copy at most 10 seconds old
  is used.
- **What is kept**: the pending row holds the SHA-256 of the token and of the browser's ceremony secret, never either one; it ends at the
  link's `exp` or 300 seconds after the start, whichever is first, and the sweep removes it. A refused or abandoned link leaves only its
  used id (`registry_used_link_ids`) until `exp`, if it got as far as check 2. The id is recorded as used only by check 2, so a link
  refused at its shape, by a failed directory fetch, at check 1, or in check 2 before the id is recorded (its audience and times), is
  not used up. The page forgets the link on any refusal and asks for a new one either way.
- **A stale `prefix_length`.** When the registry answers `PREFIX_TOO_LONG` (this server's stored length is longer than the registry's
  now), the start reads `GET /v1/info` again, stores the length and asks once more; only if that fails too is the link
  `REGISTRY_UNAVAILABLE`.
- **Refused before the checks.** A token whose shape does not parse logs `fed.link.refused_early` with `reason: 'shape'` and no check
  number. An id already used is refused at check 2 (`fed.link.refused`, `check: 2`). An id another start of the link holds as pending
  logs `fed.link.refused_pending` with the issuer's id. A pending insert that fails logs `fed.link.pending_store_failed` at error level.
- **The receipt's issuer** must equal `REGISTRY_URL` exactly (check 3). A deployment whose `REGISTRY_URL` differs from the registry's own
  `REGISTRY_PUBLIC_URL` refuses every link at check 3, and the `fed.link.refused` line says so.

## Suspending an identity

A platform admin of a server the registry permits to suspend (`can_suspend`, D-2026-12-25-005) can suspend a local user's identity across the
network and lift that suspension again (amalit-server#8935, S10): `suspendIdentity(userRef)` and `unsuspendIdentity(userRef)` (`userRef`: the user's id, handle or email; an unknown one is `NOT_FOUND`, a blank one or an email naming two accounts `BAD_USER_INPUT`).

- **Who may.** A platform admin (`ADMIN` or `OWNER`) who is a person on a **fresh portal sign-in** (the ten minutes of cor:aut:020:03, as
  `deleteUser` and `issueAccountLink`). An API key, an App key, a session, an impersonation and a worker's credential are refused. The server
  does not guess the permission: a server without `can_suspend` gets `REGISTRY_NOT_PERMITTED` from the registry's own answer. An admin cannot
  suspend themselves (`BAD_USER_INPUT`; lifting their own is allowed, and a user deleted here since can still be lifted); a user with no identity at the registry gets `NO_IDENTITY`.
- **What is sent.** One `POST` with the identity id in its body, and nothing else: no reason, no name, no user id. These two are the only requests
  that carry a whole identity id (`test/noWholeId.test.ts`). The registry learns which server suspended which id, because it must let only that
  server lift it. The action table `registry_admin_actions` records the actor, the action and the local user (never an identity
  id), one row per use, suspended twice included. The row is written before the call (`detail.outcome` `attempted`, then `applied`, `failed` (the registry refused), `unknown` (it could not be reached) or `applied-unknown` (it applied the call but
  answered a state outside active, suspended and deleted: amalit-server#10020)), so a change the registry applied is never unrecorded.
- **What it does.** It reaches every joined server, this one included. Each server decides what a suspension does there (the policy of S9: `block`
  refuses a new sign-in and ends no session; `ignore` does nothing). **An admin of a server set to `ignore` should know the person can still sign in
  there.** A suspension deletes nothing, here or anywhere, and is reversible.
- **Lifting.** A server lifts only its own suspension. While another server's, or the operator's, still stands, `unsuspendIdentity` answers
  `state: SUSPENDED` and the local flag stays. Only this server or Amalit can lift a suspension this server set.
- **The local flag has one writer.** `suspendFromHere.ts` never writes `users.registry_suspended_at`. After the call it pulls the feed from the
  cursor and S9's `applyChanges` writes the flag in the feed's order; if the pull fails, the registry's push does it a moment later. (A write from the
  answer would go around the order: an unsuspend answered `active` followed by another server's suspension would be wiped for good.) The answer's
  `state` is the registry's, the flag follows: the enum `IdentitySuspensionState` (`SUSPENDED`, `ACTIVE`, `DELETED` for an identity the
  operator deleted; amalit-server#10020). Any other word from the registry is an internal error logged as `fed.suspend.state_unknown`
  (no word, no id), after the outcome is recorded as `applied-unknown` and the feed is pulled.
- **Failures.** The registry down: `REGISTRY_UNAVAILABLE` and nothing changed locally (the attempt is still recorded, as `unknown`: the registry may have applied it before the answer was lost). The registry's limit of 60 suspends an hour per
  server: `REGISTRY_RATE_LIMITED` ("try again later"; `callRegistry(fn, { keep: [...] })` lets `NOT_PERMITTED`, `IDENTITY_UNKNOWN` and `RATE_LIMITED` through
  instead of folding the last into `REGISTRY_UNAVAILABLE`). `IDENTITY_UNKNOWN` for a local user means this server's data and the registry's disagree: it is an internal error, logged
  as `fed.suspend.identity_unknown` (no id), and nothing is cleared. An island: `ISLAND`, no outbound call.
- **Read side.** `User.registrySuspended: Boolean` says whether the identity is suspended in the network, from the feed. It does not say who suspended
  it. It answers the person themselves and a platform admin; for everyone else (an impersonation included) it is `null`, not an error.
