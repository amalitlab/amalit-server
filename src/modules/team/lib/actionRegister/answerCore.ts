/** #3470/#3491: the one register-answer gate, shared by action answers and task warnings (cor:agt:110:03). */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import type { ActionAnswer } from '../../../platform/needs.js';
import { RegisterLookup } from './lookup.js';

/** hadron-server#7539: one declaration, `platform`'s, the contract of its slot `actionAnswers`; `team` fills it and hands it on. */
export type { ActionAnswer };

/**
 * The answer, read through ONE lookup inside an open bounded read (cor:agt:110:03, rulings 0163, 0164, 0176): MAPPED,
 * UNMAPPED or UNRESOLVED only when the caller may read every system memory on the chains looked up, else WITHHELD.
 * Shared by action answers and task warnings so there is one gate. A throw is the caller's to turn into WITHHELD.
 */
export async function answerWithLookup(lookup: RegisterLookup, c: ContextBase, code: string, agentId: string): Promise<ActionAnswer> {
  const empty: ActionAnswer = { code, state: 'UNMAPPED', taskLoc: null, taskUrn: null };
  const team = await lookup.teamMemory();
  if (!team) return empty;
  for (const id of await lookup.chain(team)) if (!await lookup.readable(c, id, 'reader')) return { ...empty, state: 'WITHHELD' };
  const entry = await lookup.entry(code);
  if (entry.state !== 'FOUND') return { ...empty, state: entry.state };
  const agent = await lookup.tx.agent.findFirst({ where: { id: agentId, deletedAt: null }, select: { systemMemoryId: true } });
  const memoryId = agent?.systemMemoryId;
  if (memoryId) {
    for (const id of await lookup.chain(memoryId)) if (!await lookup.readable(c, id, 'reader')) return { ...empty, state: 'WITHHELD' };
    const task = (await lookup.task(memoryId, entry.taskLoc))?.task;
    if (task) return { code, state: 'MAPPED', taskLoc: task.loc, taskUrn: task.urn };
  }
  return { ...empty, state: 'UNRESOLVED', taskLoc: entry.taskLoc };
}

/**
 * hadron-server#6891 (slice 27 of #6864): the register answers of ONE bounded read, for a caller below `team` (`proj`'s
 * task warnings, through its slot `registerAnswers`). It opens one {@link RegisterLookup} on the read's transaction,
 * gated as the caller `c` (never an ungated worker lookup), and answers each code through {@link answerWithLookup}, the
 * one gate. `teamMemoryHint` is the App's team memory when the caller already knows it (null: it has none); `teamMemory`
 * answers it for the next read. Exactly what `resolvers.taskWarnings.ts` built itself before: one lookup, shared by every
 * code of the read.
 */
export function openRegisterAnswers(
  tx: Prisma.TransactionClient, c: ContextBase, appId: string, deadline: number, teamMemoryHint?: string | null,
): { answer: (code: string, agentId: string) => Promise<ActionAnswer>; teamMemory: () => Promise<string | null> } {
  const lookup = new RegisterLookup(tx, c, appId, deadline, false, teamMemoryHint);
  return {
    answer: (code, agentId) => answerWithLookup(lookup, c, code, agentId),
    teamMemory: () => lookup.teamMemory(),
  };
}
