/**
 * hadron-server#8039 — test follow-ups from #7995's BLIND (#7100): the suite's environment blanks both names of the
 * engine-tracing switch (F14), and `runJobPass` calls its pass synchronously (F11).
 */
import { describe, expect, it } from 'vitest';
import { readPrismaEngineTracing } from './prismaEngine.js';
import { runJobPass } from './jobLine.js';
import { currentWorkScope } from './workScope.js';

describe('#8039 F14: the suite blanks both names of AMALIT_TRACE_PRISMA_ENGINE', () => {
  it('the current name and the former name are both blank, so a dev .env switches engine tracing on in no test', () => {
    // readRenamedEnv reads AMALIT_ first; HADRON_ only when AMALIT_ is unset or blank. Both blank: the switch is unset.
    expect(process.env.AMALIT_TRACE_PRISMA_ENGINE).toBe('');
    expect(process.env.HADRON_TRACE_PRISMA_ENGINE).toBe('');
    expect(readPrismaEngineTracing()).toBe(false);
  });
});

describe('#8039 F11: runJobPass calls its pass synchronously', () => {
  it('the pass has run, inside its job scope, before runJobPass returns its promise', async () => {
    // The in-memory cache sweeps (session keys, app keys, MCP transports) start a pass and do not await it: their sweep
    // must happen in the timer's own turn, as it did before #7100 wrapped it.
    let surface: string | undefined;
    const pass = runJobPass('mk8039-sync', () => {
      surface = currentWorkScope()?.surface;
      return 0;
    });
    expect(surface).toBe('job');
    await expect(pass).resolves.toBe(0);
  });
});
