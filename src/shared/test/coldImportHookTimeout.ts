// Each setup `beforeAll` that cold-imports a module graph (`composition/test/fillAboveCore.ts`, `platform/test/fill.ts`) passes
// this limit. That is CPU work, and on a loaded host it outlasts vitest's 10 s hook default, which fails the whole test file in
// setup (#7688). Under a synthetic stress (16 busy loops and the vitest process on one CPU) the slowest hook took 74.7 s,
// against about 2 s for its imports on an unpinned run. The price: a hung import now takes two minutes to fail. This limit is
// for these hooks alone; the global `hookTimeout` stays. A stress far harsher than host load (a 50 times slowdown of the whole
// process) would outlast any fixed limit; the gate is the 16-loop method (ruling of 2026-12-22 on #7810).
export const COLD_IMPORT_HOOK_TIMEOUT_MS = 120_000;
