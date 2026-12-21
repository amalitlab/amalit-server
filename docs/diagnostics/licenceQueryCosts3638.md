# Personal-org Agent licence-check SQL diagnostic (#3638)

Product source `f2ce9a07a1cc916a231567cfaf9e78db22e9727a`; diagnostic revision `0732f2876a9202c3c132682cdd7a9156daab5449`, harness SHA256 `5a4f39fdc8d16c01729bd63d5852c8a96faa2f70d78e0a706e64eb52bd9f77d6`. PostgreSQL 17.12 (Debian), Prisma `6.19.2`, Node `v22.23.3`. Synthetic run-owned local database only; no product changes, tuning, cache, SQL ceilings, latency or production measurement. The first campaign (baseline `cd0da474`) is in this file's history.

## Reproduction

The 216-measurement campaign is skipped by default, including in serial mode. Only `AMALIT_3638_RUN=1` opts in; the lightweight observer and fixture-guard unit tests remain in the normal suite. Use a NEW artifact path (an existing path is refused to prevent stale-success evidence):

```sh
AMALIT_3638_RUN=1 AMALIT_3638_ARTIFACT=/private/scratch/new-licence-count.json AMALIT_TEST_MAX_WORKERS=2 NODE_OPTIONS=--max-old-space-size=4096 node_modules/.bin/vitest run src/shared/test/diagnostics/queryCount3638.test.ts src/modules/platform/api/graphql/schema/resolvers.licenceQueryCosts3638.test.ts
```

The parallel harness creates its schema-specific run-owned worker clone. Before cleanup/seeding the diagnostic requires parallel mode, the scope/PID/pool-derived worker DB name, exact configured URL pathname, and current_database() equality on BOTH fixture and measured clients. No shared dev/production/serial/base DB may be used. The dedicated measured client disconnects in afterAll; clone cleanup belongs to the test harness.

## Observer and workload

Actual dedicated Prisma query events, not source estimates or model-operation counts. Setup uses a separate client outside spans; initial client/ownership/version queries are outside the span. A later named SELECT event drains awaited work, then is excluded; an exact SELECT 1 positive control catches a silent listener or counted barrier. Span overlap refuses. While a measured span is active, a diagnostic-only proxy rejects calls through the known exported fixture/global client, including previously captured methods; setup remains allowed outside spans. An injected global-client call fails before issuing SQL. This guards the known shared client, not arbitrary future clients: inventory and guard coverage must be revisited when new clients appear. Table histograms count statements mentioning quoted tables through FROM/JOIN/UPDATE/INTO; joins make categories overlap, so never sum them as SQL totals. The quoted-table classifier accepts arbitrary quoted schema names but remains a limited regex, not a SQL parser; unclassified statements still count toward SQL totals. No query params, full SQL, credentials or real data are persisted.

Each of 1 and 3 DISTINCT Agents has its own org-owned definition and physical App install; one install memory per Agent, one App, no imported/derived witnesses. First Agent alone gets an approved compiled prompt for preview/chat. Both owner and outsider are AppMembers; only owner is an org READER. Active subscriptions are seeded for the owner. States: active personal-org; owner membership soft-revoked; current-owner licence with outsider viewer; no-user App principal (function-level shape, not middleware/wire auth); PUBLIC org Agent; org-owned App control. Each path runs twice consecutively using the same explicit Context and client. No HTTP/requestAsyncLocalStorage/warm-pool/cache-hit claim. No genuine concurrent revocation/race or expired/deleted subscription workload.

The direct text/license helpers report only THEIR extra qualification, not overall authorization. Thus boot preview can serve for outsider/userless diagnostic shapes while the caller-facing pointer gate is NOT being exercised. getAppMemoryCandidates returns provenance candidates, NOT an authorization decision; downstream path outputs are separately checked. org-App helper zero-query qualification bypass is not proof of overall access. Point/chat paths select the first Agent only, whereas helper/roster paths process all 1/3; their scaling dimensions are intentionally different.

Fixed roster: 6 states × 2 Agent counts × 9 paths × 2 repeats = 216 observations plus 1 observer control. Each Agent-count test requires 108 selected rows; artifact complete=true requires 217. A filtered single-count run writes complete=false. Artifact creation follows both client ownership checks. Output starts incomplete, progress is retained if the campaign fails, and a refused existing path is never overwritten by teardown. Barrier waits have an explicit 10-second bound; each opted-in Agent-count case has a 60-second bound. Numeric values below are observations only; tests assert semantics/instrumentation, NOT these counts as budgets. The committed JSON holds the campaign above and its harness provenance; it is not imported as an assertion baseline. New runs record their own pre-campaign revision, dirty status, support-file hash scope and runtime versions. Missing git refs are labeled as a provenance limit rather than discarding measurements. Render a complete new artifact with `node scripts/diagnostics/render-licence-counts3638.mjs ARTIFACT.json`; the renderer validates the complete matrix before emitting the table. Source-before/after regression cost and caller traffic weights are not measured.

## Measured SQL counts

Re-measured for #7527 (the baseline campaign's counts had moved, and a licensed `userless` App key is now served on the chat paths, #3653). The tests assert no count.

| State | Path | 1 Agent(s) first/same-context-repeat | 3 Agent(s) first/same-context-repeat |
|---|---|---:|---:|
| active | licence-helper | 3 / 3 | 7 / 7 |
| active | text-helper | 5 / 5 | 11 / 11 |
| active | installed-licence | 8 / 8 | 18 / 18 |
| active | app-memory-candidates | 16 / 16 | 16 / 16 |
| active | readable-install-memories | 7 / 7 | 7 / 7 |
| active | participant-system-folds | 16 / 16 | 16 / 16 |
| active | chat-carrier-apps | 16 / 16 | 16 / 16 |
| active | serve-chat-prompt | 30 / 30 | 30 / 30 |
| active | boot-serve-preview | 22 / 22 | 22 / 22 |
| owner-revoked | licence-helper | 2 / 2 | 4 / 4 |
| owner-revoked | text-helper | 3 / 3 | 5 / 5 |
| owner-revoked | installed-licence | 7 / 7 | 15 / 15 |
| owner-revoked | app-memory-candidates | 12 / 12 | 12 / 12 |
| owner-revoked | readable-install-memories | 5 / 5 | 5 / 5 |
| owner-revoked | participant-system-folds | 12 / 12 | 12 / 12 |
| owner-revoked | chat-carrier-apps | 10 / 10 | 10 / 10 |
| owner-revoked | serve-chat-prompt | 12 / 12 | 12 / 12 |
| owner-revoked | boot-serve-preview | 3 / 3 | 3 / 3 |
| outsider | licence-helper | 3 / 3 | 7 / 7 |
| outsider | text-helper | 5 / 5 | 11 / 11 |
| outsider | installed-licence | 8 / 8 | 18 / 18 |
| outsider | app-memory-candidates | 15 / 15 | 15 / 15 |
| outsider | readable-install-memories | 7 / 7 | 7 / 7 |
| outsider | participant-system-folds | 15 / 15 | 15 / 15 |
| outsider | chat-carrier-apps | 16 / 16 | 16 / 16 |
| outsider | serve-chat-prompt | 18 / 18 | 18 / 18 |
| outsider | boot-serve-preview | 22 / 22 | 22 / 22 |
| userless | licence-helper | 3 / 3 | 7 / 7 |
| userless | text-helper | 4 / 4 | 8 / 8 |
| userless | installed-licence | 8 / 8 | 18 / 18 |
| userless | app-memory-candidates | 14 / 14 | 14 / 14 |
| userless | readable-install-memories | 0 / 0 | 0 / 0 |
| userless | participant-system-folds | 0 / 0 | 0 / 0 |
| userless | chat-carrier-apps | 13 / 13 | 13 / 13 |
| userless | serve-chat-prompt | 40 / 40 | 40 / 40 |
| userless | boot-serve-preview | 22 / 22 | 22 / 22 |
| public | licence-helper | 1 / 1 | 1 / 1 |
| public | text-helper | 1 / 1 | 1 / 1 |
| public | installed-licence | 6 / 6 | 12 / 12 |
| public | app-memory-candidates | 11 / 11 | 11 / 11 |
| public | readable-install-memories | 4 / 4 | 4 / 4 |
| public | participant-system-folds | 11 / 11 | 11 / 11 |
| public | chat-carrier-apps | 10 / 10 | 10 / 10 |
| public | serve-chat-prompt | 23 / 23 | 23 / 23 |
| public | boot-serve-preview | 20 / 20 | 20 / 20 |
| org-app | licence-helper | 0 / 0 | 0 / 0 |
| org-app | text-helper | 0 / 0 | 0 / 0 |
| org-app | installed-licence | 4 / 4 | 6 / 6 |
| org-app | app-memory-candidates | 9 / 9 | 9 / 9 |
| org-app | readable-install-memories | 3 / 3 | 3 / 3 |
| org-app | participant-system-folds | 9 / 9 | 9 / 9 |
| org-app | chat-carrier-apps | 8 / 8 | 8 / 8 |
| org-app | serve-chat-prompt | 22 / 22 | 22 / 22 |
| org-app | boot-serve-preview | 19 / 19 | 19 / 19 |

The same-context repeat counts match the first observations in this campaign; that is not a universal no-cache claim. Active licence helper 1→3 Agents gives 3→7 statements; active text helper gives 5→11. Compatible Agent findUnique calls batch: three-Agent licence calls have 1 Agent-reading SQL plus 3 membership and 3 subscription statements; text calls have 2 Agent-reading SQL plus 6 membership and 3 subscription statements. Organization joins overlap membership counts. Consequently neither raw 3N nor 5N is an observed general cost formula. Single-Agent chat serve 30 includes qualification, current Agent/App reads, compiled-prompt resolution and other serving work; it is not all attributable to this one helper.

## Source-current inventory and scope gaps

Paths are the current ones; the inventory was taken at product baseline cd0da474 (before the module split).

| Location | Role / measured path |
|---|---|
| src/modules/platform/lib/auth/personalOrgAgentInstall.ts | licence/text helper and nested call; directly measured |
| src/modules/core/mcp/access-control.ts | buildAppMemoryMap and installedSystemMemoryFolds; reached through getAppMemoryCandidates / participantSystemMemoryFolds |
| src/modules/platform/lib/auth/installMemory.ts | point audience and readable list; list measured, point audience inventory only |
| src/modules/platform/lib/appAgent.ts | active install licence loops; isAgentInstalledAndLicensed and chat carrier measured |
| src/modules/platform/api/graphql/schema/agentChatAccess.ts | carrier admission, directly measured |
| src/modules/platform/api/graphql/schema/resolvers.mutation.chat.ts | serve helper directly measured; startChat known-install branch and public start/send transactions NOT executed |
| src/modules/platform/api/graphql/schema/resolvers.worker.ts | recorded/live worker text inventory only |
| src/modules/platform/lib/auth/sessionScopedMemoryIds.ts | session scope inventory only |
| src/modules/platform/lib/bootPrompt/serve.ts | shared serve licence through preview/chat |
| src/modules/platform/lib/workerCasting.ts | cast/preview plan inventory only |

Not a complete cost census: no end-to-end MCP/HTTP, full chat lifecycle, worker/session/cast paths, transaction contention, item/derived/shared-target installations, many Apps, opposing async contexts or production cardinalities. Existing #3459 measures a DIFFERENT roster and cannot be subtracted from these counts as an optimization baseline. This campaign establishes an initial reproducible workload; any batching/memoization/tuning suggestion needs a separate issue/law/gate. No numeric ceilings approved here.

Validation of the first campaign (baseline `cd0da474`): observer red checkpoint 3bf8e0ced0 gave 2 failed/1 passed; completed observer and campaign 5/5; silent-listener and counted-barrier faults each failed the exact `SELECT 1` discriminator.

Path SQL totals remain entirely observational, including zero-query cases; only the separate SELECT1 instrumentation control asserts an exact statement count.
