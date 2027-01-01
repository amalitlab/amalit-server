/**
 * hadron-server#7679 — how often clients still use the former `X-Hadron-*` headers and `hadron_*` cookies, so the date they
 * stop being accepted can be set from data (Holger, QAUD, 2027-01-01: count first, then set the date from the count).
 *
 * One `former_name.use` line per former name per interval (default 60 s), and none for a name nothing read in the interval.
 * Each line carries the `surface` (`header` or `cookie`), the former `name`, the `count` of reads that fell back to it since
 * the last line, and `interval_ms`. `first_interval: true` marks a process's first line: the tally lives in the process, so a
 * restart resets it, and a reader sums the lines of a deployment over the window.
 *
 * Nothing a request carries is in a line: the name comes from the helper's closed list (`renamedRequestNames.ts`), never from
 * the request, and there is no value, user, session, address, App, memory or URL. The timer is unref'd, and a logger that
 * throws loses the line only.
 */
import { takeFormerNameUse } from '../renamedRequestNames.js';
import { log } from '../log/index.js';

/** The fields of one `former_name.use` line. Exported for tests. */
export function formerNameFields(use: { surface: string; name: string; count: number }, intervalMs: number, firstInterval: boolean): Record<string, unknown> {
  return { event: 'former_name.use', surface: use.surface, name: use.name, count: use.count, interval_ms: Math.round(intervalMs), first_interval: firstInterval };
}

export interface FormerNameLine {
  stop(): void;
  /** Write the lines for the time since the last one now (shutdown, and tests). */
  flush(): void;
}

let running: FormerNameLine | null = null;

/** Start writing the lines every `intervalMs` (default 60 s). Once per process: a second call hands back the running one. */
export function startFormerNameLine(opts: { intervalMs?: number } = {}): FormerNameLine {
  if (running) return running;
  const intervalMs = opts.intervalMs ?? 60_000;
  let lastAt = Date.now();
  let first = true;
  const flush = () => {
    const now = Date.now();
    try {
      for (const use of takeFormerNameUse()) log.info(formerNameFields(use, now - lastAt, first));
    } catch {
      // A failing logger loses the lines only.
    } finally {
      lastAt = now;
      first = false;
    }
  };
  const timer = setInterval(flush, intervalMs);
  timer.unref();
  const line: FormerNameLine = {
    stop: () => {
      clearInterval(timer);
      if (running === line) running = null;
    },
    flush,
  };
  running = line;
  return line;
}

/** Stop this process's line, if one runs (server shutdown), after writing the last partial interval. */
export function stopFormerNameLine(): void {
  running?.flush();
  running?.stop();
}
