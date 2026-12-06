/** Shared question containment for generic memory paths (cor:dmo:140:04). */
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../generated/prisma/index.js';

export const QUESTION_ROLE = 'question';
export const QUESTION_FAMILY_WHERE: Prisma.NodeWhereInput = {
  OR: [{ role: QUESTION_ROLE }, { role: { startsWith: `${QUESTION_ROLE}.` } }],
};
export function questionContainedError(what: string, codes: string[] = []): GraphQLError {
  return new GraphQLError(
    `${what} is refused: it would delete, move or merge a question or a question log. ` +
      'Questions are never deleted or moved; a question is withdrawn through its own operation.',
    { extensions: { ...(codes.length > 0 ? { questionLocs: codes.slice(0, 50) } : {}), code: 'QUESTION_CONTAINED' } },
  );
}
export async function memoryHoldsQuestions(db: Pick<Prisma.TransactionClient, 'node'>, memoryId: string): Promise<boolean> {
  return (await db.node.findFirst({ where: { memoryId, ...QUESTION_FAMILY_WHERE }, select: { id: true } })) != null;
}
