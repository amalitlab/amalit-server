// Each setup `beforeAll` that cold-imports a module graph (`composition/test/fillAboveCore.ts`, `platform/test/fill.ts`) passes
// this limit. That is CPU work, and on a loaded host it outlasts vitest's 10 s hook default, which fails the whole test file in
// setup (#7688). #8004 cut what the hooks import; under the 16-loop method (the vitest parent unpinned, its worker pinned to one
// CPU with 16 busy loops, `src/shared/lib/telemetry`) the slowest hook then took 55.5 s, against over 120 s before. 90 s leaves
// headroom over that. The remaining cost is mostly the generated Prisma client the first hook loads. The price: a hung import
// takes 90 s to fail. This limit is for these hooks alone; the global `hookTimeout` stays. A stress far harsher than host load
// would outlast any fixed limit; the gate is the 16-loop method (rulings of 2026-12-22 on #7810 and #8004).
export const COLD_IMPORT_HOOK_TIMEOUT_MS = 90_000;
