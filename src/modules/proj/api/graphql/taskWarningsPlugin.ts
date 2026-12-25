/**
 * #2198 — copy the task warnings a request collected (`ctx.taskWarnings`, filed by the four task mutations after
 * their write committed) into the response's `extensions.warnings`. The data and error envelope are untouched; a
 * mutation that errored contributes none; per-operation and per-response caps are applied here (deterministically).
 * #2063 plain-pin advice joins the same response-level carrier after committed node writes.
 * See src/modules/proj/api/graphql/schema/resolvers.taskWarnings.ts and src/modules/core/lib/includes/plainPinWarnings.ts.
 */

import { resetNewLinkWarnings, responseNewLinkWarnings, takeReverseEdgeWarnings, type ReverseEdgeAdvice } from '../../../core/lib/reverseEdgeWarning.js';
import { beginIncludeWarningPath, responseIncludePinWarnings, resetIncludePinWarnings } from '../../../core/lib/includes/plainPinWarnings.js';
import type { ApolloServerPlugin } from '@apollo/server';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { emitNodeWriteWarnings, flushTaskWarningHistory, MAX_WARNINGS_PER_RESPONSE, shapeResponseWarnings, type TaskWarningsContext } from './schema/resolvers.taskWarnings.js';

export const taskWarningsPlugin: ApolloServerPlugin<Context> = {
  async requestDidStart(requestContext) {
    if (requestContext.contextValue) {
      resetIncludePinWarnings(requestContext.contextValue);
      resetNewLinkWarnings(requestContext.contextValue);
    }
    const edgeWarnings: Array<{ path: string } & ReverseEdgeAdvice> = [];
    return {
      async executionDidStart() {
        return {
          willResolveField({ contextValue, info }) {
            if (!contextValue || info.parentType.name !== 'Mutation') return;
            const path = String(info.path.key);
            const finish = beginIncludeWarningPath(contextValue, path);
            return (_error: Error | null, result: unknown) => {
              finish();
              if (result && typeof result === 'object') {
                for (const warning of takeReverseEdgeWarnings(result)) edgeWarnings.push({ path, ...warning });
              }
            };
          },
        };
      },
      async willSendResponse(requestContext) {
        const ctx: TaskWarningsContext | undefined = requestContext.contextValue;
        if (!ctx) return;
        await emitNodeWriteWarnings(ctx);
        const collected = ctx.taskWarnings;
        const body = requestContext.response.body;
        if (body.kind !== 'single') return;
        const errored = new Set<string>();
        for (const e of body.singleResult.errors ?? []) {
          const head = e.path?.[0];
          if (typeof head === 'string') errored.add(head);
        }
        await flushTaskWarningHistory(ctx, errored);
        // Node-write advice is dropped only when the write itself failed (its root result is null). A field error
        // inside a committed write's response, such as a selected `content` over a resolution limit
        // (hadron-internal#40), must not drop the warning that explains it.
        const data = body.singleResult.data as Record<string, unknown> | null | undefined;
        const failedWrites = new Set([...errored].filter((head) => data?.[head] == null));
        // The shared response cap applies in carrier order; edge advice can be truncated.
        const warnings = [...shapeResponseWarnings(collected ?? [], errored), ...await responseIncludePinWarnings(ctx, failedWrites), ...edgeWarnings.filter(warning => !failedWrites.has(warning.path)), ...await responseNewLinkWarnings(ctx, failedWrites)].slice(0, MAX_WARNINGS_PER_RESPONSE);
        if (warnings.length === 0) return;
        body.singleResult.extensions = { ...body.singleResult.extensions, warnings };
      },
    };
  },
};
