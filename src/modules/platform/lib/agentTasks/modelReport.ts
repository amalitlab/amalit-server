/**
 * What a report of a session's model writes, whoever reports it (hrn:node:hadronmemory.com:specs:cor:agt:060:04): the
 * session's own holder (updateSession, the resume of an open session) or, since #9336, its host. One definition, so the
 * family rules cannot drift between the two.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { deriveFamily } from '../family.js';
import { recordModelReport, type EffortLevel } from './runSettings.js';

/**
 * An explicit family wins, otherwise a supplied model is read against the session's STORED tool (never a transport's).
 * Null/omitted input never clears, and a model nothing classifies keeps the existing family rather than guessing one.
 *
 * #9336: a report of a model or a family replaces `modelReportVersion`, so a host report made from the older state is
 * discarded. An effort alone says nothing about the model and leaves it.
 */
export function modelFamilyRefresh(
  explicitFamily: string | null,
  llmModel: string | null | undefined,
  storedTool: string | null,
  /** #4291: the effort the session reports, written beside the model and family; null or omitted never clears. */
  effort: EffortLevel | null = null,
): { llmModel?: string; modelReportedAt?: Date; family?: string; effort?: EffortLevel; modelReportVersion?: string } {
  const family = explicitFamily ?? (llmModel != null ? deriveFamily({ llmModel, tool: storedTool }) : null);
  return {
    // #2252: a supplied model IS a report, so it stamps the time (a repeat of the same model refreshes it).
    ...(llmModel != null ? { llmModel, modelReportedAt: new Date() } : {}),
    ...(family != null ? { family } : {}),
    ...(effort != null ? { effort } : {}),
    ...(llmModel != null || explicitFamily != null ? { modelReportVersion: generateId() } : {}),
  };
}

/**
 * #9336 — write a host's accepted report: the session's model, family, report time and version, and the worker's record.
 * Not session activity, so `updatedAt` is written back as it was. The caller holds the worker row and then the session
 * row FOR UPDATE and has judged the report under them. Answers the new version.
 */
export async function applyHostModelReport(
  tx: Prisma.TransactionClient,
  session: { id: string; tool: string | null; updatedAt: Date | null },
  report: { llmModel: string; family: string | null; observedAt: Date },
): Promise<string> {
  const refresh = modelFamilyRefresh(report.family, report.llmModel, session.tool);
  await tx.session.update({ where: { id: session.id }, data: { ...refresh, modelReportedAt: report.observedAt, updatedAt: session.updatedAt } });
  await recordModelReport(tx, session.id);
  return refresh.modelReportVersion!;
}
