/**
 * A transaction stand-in for the lock-set tests (#6276): it records each raw statement and answers the resolution
 * query with the pairs it was given. Shared so the lock-set tests of every module read one definition.
 */
import { vi } from 'vitest';

export type RecordedCall = { kind: 'query' | 'execute'; sql: string; values: unknown[] };

export function recordingTx(resolved: Array<{ h1: number; h2: number }> = []) {
  const calls: RecordedCall[] = [];
  const tag = (kind: RecordedCall['kind'], answer: unknown) =>
    vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind, sql: strings.join('?').replace(/\s+/g, ' ').trim(), values });
      return answer;
    });
  return { tx: { $queryRaw: tag('query', resolved), $executeRaw: tag('execute', 1) } as never, calls };
}
