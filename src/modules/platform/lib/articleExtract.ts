/**
 * Server-side main-content extraction for importNode's URL path (#457).
 *
 * hadrontool-pdf deliberately does NOT extract main content
 * (cor:cnv:010:00) — callers pass reader-mode content. For server-fetched
 * pages the reader step happens here, in a child process (`articleExtractChild.ts`) with a time limit and a heap limit
 * (hadron-internal#160). A process and not a worker thread: V8 can end the whole process when a thread reaches its heap
 * limit.
 *
 * Returns null when Readability can't identify an article, and when the extraction did not finish within its limits:
 * either way the caller converts the whole page (cor:api:130:01).
 */

import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ArticleExtractJob } from './articleExtractChild.js';

export interface ExtractedArticle {
  /** Readability's cleaned article HTML — feed this to the converter. */
  contentHtml: string;
  title?: string;
}

/**
 * For one import in all: the wait for a slot, the child's start (about half a second) and the extraction. A page at the
 * import cap (5M characters) of plain paragraphs needs about 5 s.
 */
export const ARTICLE_EXTRACT_TIME_LIMIT_MS = 10_000;
/** Extractions running at once in this server process. */
export const ARTICLE_EXTRACT_MAX_RUNNING = 2;
/** Imports waiting for a slot. Each holds its page in memory, so a further one stores the whole page at once. */
export const ARTICLE_EXTRACT_MAX_WAITING = 8;
export const ARTICLE_EXTRACT_HEAP_LIMIT_MB = 512;

// The server runs from source (tsx) in production and tests, and from dist after `pnpm build`. Node strips the types of
// the source file itself.
const CHILD_FILE = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './articleExtractChild.ts' : './articleExtractChild.js', import.meta.url),
);

let running = 0;
/** Oldest first. */
const waiting = new Set<() => void>();

/** Takes a slot; throws when none comes free within `limitMs`, or at once when too many wait already. */
async function takeSlot(limitMs: number): Promise<void> {
  if (running < ARTICLE_EXTRACT_MAX_RUNNING) {
    running++;
    return;
  }
  if (waiting.size >= ARTICLE_EXTRACT_MAX_WAITING) throw new Error('too many imports are waiting');
  await new Promise<void>((resolve, reject) => {
    const granted = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      waiting.delete(granted);
      reject(new Error('no slot came free'));
    }, limitMs);
    waiting.add(granted);
  });
}

/** Hands the slot to the longest waiter, or frees it. */
function releaseSlot(): void {
  const [next] = waiting;
  if (next) {
    waiting.delete(next);
    next();
  } else running--;
}

/** Settles only once the child has ended, so a slot is never handed on while its child still runs. */
function runChild(job: ArticleExtractJob, limitMs: number, heapLimitMb: number): Promise<ExtractedArticle | null> {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD_FILE, ['article-extract'], {
      execArgv: [`--max-old-space-size=${heapLimitMb}`],
      // The child parses pages from outside: it gets none of the server's environment.
      env: {},
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let answer: { article: ExtractedArticle | null } | undefined;
    let timedOut = false;
    const kill = (): void => void child.kill('SIGKILL');
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, limitMs);
    // A child busy with a page does not notice that the server is gone.
    process.once('exit', kill);
    const ended = (): void => {
      clearTimeout(timer);
      process.off('exit', kill);
    };
    child.once('message', (article) => {
      answer = { article: article as ExtractedArticle | null };
      kill();
    });
    // Never started (no 'exit' follows), or the page could not be handed over (the kill makes 'exit' follow).
    child.on('error', (err) => {
      if (child.pid !== undefined) return kill();
      ended();
      reject(err);
    });
    child.once('exit', (code, signal) => {
      ended();
      if (answer) resolve(answer.article);
      else reject(new Error(timedOut ? 'time limit reached' : `the child ended early (${signal ?? `code ${code}`})`));
    });
    child.send(job, () => {}); // a failed send also ends in 'exit': the child has died or never answers in time
  });
}

export async function extractArticle(
  html: string,
  url: string,
  {
    timeLimitMs = ARTICLE_EXTRACT_TIME_LIMIT_MS,
    heapLimitMb = ARTICLE_EXTRACT_HEAP_LIMIT_MB,
  }: { timeLimitMs?: number; heapLimitMb?: number } = {},
): Promise<ExtractedArticle | null> {
  const deadline = performance.now() + timeLimitMs;
  let hasSlot = false;
  try {
    await takeSlot(timeLimitMs);
    hasSlot = true;
    return await runChild({ html, url }, Math.max(0, deadline - performance.now()), heapLimitMb);
  } catch (err) {
    // Never the URL or the page: both are the caller's data. A code or our own message says what stopped it.
    const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : 'unknown');
    console.warn(`[import-node] article extraction not finished, storing the whole page: ${reason}`);
    return null;
  } finally {
    if (hasSlot) releaseSlot();
  }
}
