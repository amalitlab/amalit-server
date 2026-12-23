// Each setup `beforeAll` that cold-imports a module graph (`composition/test/fillAboveCore.ts`, `platform/test/fill.ts`,
// `team/test/fill.ts`) passes this limit. That is CPU work, and on a loaded host it outlasts vitest's 10 s hook default, which
// fails the whole test file in setup (#7688). #8004 cut what the hooks import. Under the 16-loop method (the vitest parent
// unpinned, its worker pinned to one CPU with 16 busy loops, `src/shared/lib/telemetry`) the slowest hook then took about 1 s
// on a quiet host and 89.4 s at load average 21 to 26, so the limit stays 120 s. Lowering it is #8004's follow-up, #8064. The
// price: a hung import takes two minutes to fail. This limit is for these hooks alone; the global `hookTimeout` stays.
// A stress far harsher than host load would outlast any fixed limit; the gate is the 16-loop method (rulings of 2026-12-22 on
// #7810 and 2026-12-23 on #8004).
export const COLD_IMPORT_HOOK_TIMEOUT_MS = 120_000;
