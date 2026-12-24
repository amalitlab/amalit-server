// Each setup `beforeAll` that cold-imports a module graph (`composition/test/fillAboveCore.ts`, `platform/test/fill.ts`,
// `team/test/fill.ts`) passes this limit. That is CPU work, and on a loaded host it outlasts vitest's 10 s hook default, which
// fails the whole test file in setup (#7688). #8004 cut what the hooks import, and #8064 the generated Prisma client (2.3 MB)
// from the setup's graphs. Under the 16-loop method (the vitest parent unpinned, its worker pinned to one CPU with 16 busy loops,
// `src/shared/lib/telemetry`) the slowest hook then took 1.6 s in four runs at load average 24 to 52, so the limit is 30 s.
// #8051 once measured 89.4 s for the errors-and-refusals hook at load 21 to 26; that was not seen again. The price: a hung import
// takes half a minute to fail. This limit is for these hooks alone; the global `hookTimeout` stays.
// A stress far harsher than host load would outlast any fixed limit; the gate is the 16-loop method (rulings of 2026-12-22 on
// #7810 and 2026-12-23 on #8004).
export const COLD_IMPORT_HOOK_TIMEOUT_MS = 30_000;
