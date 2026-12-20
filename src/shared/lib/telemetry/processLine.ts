/**
 * hadron-server#7098 — one `process.minute` log line a minute: how busy this server process was over the minute.
 *
 * - CPU from `process.cpuUsage()`, user and system milliseconds and the share of one core. It counts every thread of
 *   the process, the Prisma query engine's among them, so it matches what the operating system reports for it.
 * - Event-loop delay, p50, p99 and max, from `monitorEventLoopDelay` (sampled every 20 ms), reset each minute.
 * - Event-loop utilisation over the minute (`performance.eventLoopUtilization`), 0 to 1.
 * - Memory at the end of the minute: RSS, heap used and heap total, in MiB.
 *
 * Only numbers about the process: nothing a request or a job carries. The timer is unref'd, so it never keeps a process
 * alive, and a logger that throws loses the line only.
 */
import { monitorEventLoopDelay, performance, type EventLoopUtilization, type IntervalHistogram } from 'node:perf_hooks';
import { log } from '../log/index.js';

const round = (n: number, places = 1) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};
const mib = (bytes: number) => round(bytes / 1_048_576);

/** What one minute measured. */
export interface ProcessSample {
  intervalMs: number;
  cpu: NodeJS.CpuUsage;
  /** In nanoseconds, as the histogram reports them; NaN or 0 when nothing was sampled. */
  delayP50: number;
  delayP99: number;
  delayMax: number;
  elu: number;
  memory: Pick<NodeJS.MemoryUsage, 'rss' | 'heapUsed' | 'heapTotal'>;
}

/** The fields of one `process.minute` line. Exported for tests. */
export function processMinuteFields(s: ProcessSample): Record<string, unknown> {
  const ms = (ns: number) => (Number.isFinite(ns) ? round(ns / 1e6, 2) : 0);
  const cpuMs = (s.cpu.user + s.cpu.system) / 1000;
  return {
    event: 'process.minute',
    interval_ms: Math.round(s.intervalMs),
    cpu_user_ms: Math.round(s.cpu.user / 1000),
    cpu_system_ms: Math.round(s.cpu.system / 1000),
    cpu_pct: s.intervalMs > 0 ? round((cpuMs / s.intervalMs) * 100) : 0,
    el_delay_p50_ms: ms(s.delayP50),
    el_delay_p99_ms: ms(s.delayP99),
    el_delay_max_ms: ms(s.delayMax),
    elu: round(s.elu, 3),
    rss_mib: mib(s.memory.rss),
    heap_used_mib: mib(s.memory.heapUsed),
    heap_total_mib: mib(s.memory.heapTotal),
  };
}

/** A running process line: `stop` ends the timer and the delay monitor. */
export interface ProcessLine {
  stop(): void;
  /** Write the line for the time since the last one now (shutdown, and tests). */
  flush(): void;
}

/** #7184 (Blind F8): the one running line of this process, so a second start does not start a second timer. */
let running: ProcessLine | null = null;

/**
 * Start writing a `process.minute` line every `intervalMs` (default 60 s). Once per process: while a line runs, a
 * second call hands back that line, whatever its options (#7184: `createServer()` may run more than once in one
 * process). Its `stop`, or {@link stopProcessMinuteLine}, ends it, and the next call starts a new one.
 */
export function startProcessMinuteLine(opts: { intervalMs?: number } = {}): ProcessLine {
  if (running) return running;
  const intervalMs = opts.intervalMs ?? 60_000;
  const histogram: IntervalHistogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  let lastAt = performance.now();
  let lastCpu = process.cpuUsage();
  let lastElu: EventLoopUtilization = performance.eventLoopUtilization();
  // #7184 (Blind F7): one sample is both this line's end and the next line's start, so no activity falls between two
  // lines; and the baseline moves in a `finally`, so a line the logger lost is not counted again in the next one.
  const flush = () => {
    const now = performance.now();
    const cpuNow = process.cpuUsage();
    const eluNow = performance.eventLoopUtilization();
    try {
      const cpu = { user: cpuNow.user - lastCpu.user, system: cpuNow.system - lastCpu.system };
      const elu = performance.eventLoopUtilization(eluNow, lastElu);
      const { rss, heapUsed, heapTotal } = process.memoryUsage();
      log.info(processMinuteFields({
        intervalMs: now - lastAt, cpu, delayP50: histogram.percentile(50), delayP99: histogram.percentile(99),
        delayMax: histogram.max, elu: elu.utilization, memory: { rss, heapUsed, heapTotal },
      }));
    } catch {
      // A failing logger loses the line only.
    } finally {
      lastAt = now;
      lastCpu = cpuNow;
      lastElu = eluNow;
      histogram.reset();
    }
  };
  const timer = setInterval(flush, intervalMs);
  timer.unref();
  const line: ProcessLine = {
    stop: () => {
      clearInterval(timer);
      histogram.disable();
      if (running === line) running = null;
    },
    flush,
  };
  running = line;
  return line;
}

/**
 * #7184 (Blind F8): stop this process's `process.minute` line, if one runs (server shutdown). #7304: it writes the line
 * for the time since the last one first, so the last partial interval is not lost.
 */
export function stopProcessMinuteLine(): void {
  running?.flush();
  running?.stop();
}
