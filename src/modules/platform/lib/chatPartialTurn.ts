/**
 * #3514 / #4036 — the partial-turn report of a chat turn.
 *
 * `processChatResponse` is not atomic: it commits the assistant message, the message counter and (amalit-server#6332 A2)
 * the turn's saved values in one transaction, and only then advances the stage. When routing is refused after that
 * commit, the refusal gains `extensions.partialTurn`, which names the parts of the turn and nothing else: no id, no task,
 * no revision. It is a report, not a promise: repeating the call appends another assistant message.
 *
 * The extraction leg's own refusal (the authoring gate on the `data` node) went with the node write in #6332 A2: a value
 * that cannot be saved is listed in `unsavedValues` and never fails the turn.
 */

/**
 * #4036 / cor:cht:020:01 (Proposed partial-turn extension): the condition refused routing after earlier legs committed.
 * #4102 F9: the parameter mirrors the resolver's `extractionPersisted`: true only when the turn saved at least one value
 * (#6332 A2: in the message's own transaction).
 */
export function routingRefusedReport(extractionPersisted: boolean): {
  persisted: Array<'ASSISTANT_MESSAGE' | 'MESSAGE_COUNTER' | 'EXTRACTION'>;
  refused: [{ component: 'STAGE_PROGRESSION'; code: 'EDGE_CONDITION_FAILED' }];
  notRun: [];
} {
  return { persisted: ['ASSISTANT_MESSAGE', 'MESSAGE_COUNTER', ...(extractionPersisted ? ['EXTRACTION' as const] : [])],
    refused: [{ component: 'STAGE_PROGRESSION', code: 'EDGE_CONDITION_FAILED' }], notRun: [] };
}
