# Sign-in removal: what support does with an open request

For platform administrators. A request to remove a lost sign-in (`requestSignInRemoval`, amalit-server#9907) takes effect seven days
after its notice was sent, unless it is stopped. This page says how support finds the open requests and what to do with each state.
The rules are in the spec `cor:aut:030:01`, "How support helps". The loops are `DISABLE_SIGN_IN_REMOVALS` (the job that takes a
request into effect) and `DISABLE_USER_DELETION_NOTICES` (the notice sender); both are in `docs/engineering/environment-variables.md`.

## Find the open requests

`openSignInRemovalsPage(first, after, offset)` (GraphQL, amalit-server#10154) lists them, oldest first, 20 a page and at most 100.
Use it as a platform administrator signed in as yourself: a key, an App, a session, a worker, a run or an impersonation is refused.
Each item has the request `id` (what `stopSignInRemoval(requestId:)` takes), `userId`, `provider`, `reason`, `requestedBy`,
`requestedAt`, `effectiveAt`, `notice`, `noticeSentAt` and `waitingPastDate`. It never shows the address the notice goes to.

```graphql
{ openSignInRemovalsPage(first: 50) { total hasMore nextCursor items { id userId provider effectiveAt notice noticeSentAt waitingPastDate } } }
```

Pass `nextCursor` back as `after` for the next page.

## What each `notice` means

| `notice` | What it means | What support does |
|---|---|---|
| `WAITING` | The notice is not sent yet. The request stays open and nothing is removed: **there is no maximum age**, and the request is not dropped. Seven full days follow the sending, and the conditions are checked again at the end. | Nothing is needed for the person's sake. If `waitingPastDate` is true, the date has passed and the notice still has not gone: look at the notice sender (`DISABLE_USER_DELETION_NOTICES`, the sender configuration, the server's log). Once it is sent, the request moves to `SENT`. |
| `SENT` | Sent at `noticeSentAt`. The removal takes effect seven days after that, and not before `effectiveAt`. | Nothing, unless the person asks to stop it. |
| `SENT_TIME_UNKNOWN` | The notice reached SENT before the send time was recorded (`sign_in_removal_notices.sent_at`). Such a request has no send time and **is never due**. | **Stop it with `stopSignInRemoval(requestId)` and ask again** (`requestSignInRemoval`); the new request has its own notice and time. Asking needs a portal sign-in at most ten minutes old, and the stopped request still counts toward the three a day: check the account has one left before you stop, or the person cannot be given a replacement today. |
| `NOT_DELIVERED` | The notice failed, could not be sent or has no row. At its date the job ends the request as `NOTICE_NOT_DELIVERED` and removes nothing. | Wait: the job ends the request at its date (you need not stop it; stopping it early is also fine). Fix the address or the sender, then ask again after it ends, with the same fresh sign-in and three-a-day limit as above. |

## Stop a request

`stopSignInRemoval(requestId)`, as yourself, stops any open request; the sign-in is never touched. The account's person can find
their own request in `mySignInRemovals` and stop it with `stopSignInRemoval`. A stopped request counts toward the account's three requests a day.
