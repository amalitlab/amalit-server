/**
 * #7757 (Holger's ruling QVC, "refuse with a typed error, as the argument form is"): a GraphQL write whose session header names a session that cannot be resolved is refused, with a typed
 * error, before any resolver runs. The header bind (`bindPresentedSession`) drops such a name by setting
 * `sessionBindingRefused`; left alone, the write then ran unattributed while the caller believed it was credited.
 *
 * Reads are not touched, and neither are the mutations that open, resume or end a session: a client holding a stale header
 * must still be able to start a new session and to end an old one (its late-metrics path), so the header can never lock a
 * caller out. The refusal does not say whether the name is unknown, ended or someone else's (cor:api:140:02).
 *
 * hadron-server#6899 (pull request 4): moved from `platform` to `auth`, as `billingOnlyPlugin` moved in pull request 1. It judges
 * only `auth`'s context (`sessionBindingRefused`) and imports only `auth`, and a server of `auth` and `core` alone needs it: that
 * server binds no session, so it marks every named session refused, and without this plugin a write under such a header would
 * run there while the full server refuses it. The mutation names below are names, not imports.
 */
import { GraphQLError } from 'graphql';
import type { OperationDefinitionNode } from 'graphql';
import type { ApolloServerPlugin } from '@apollo/server';
import { fragmentMap, topLevelFieldNames } from './impersonationReadOnlyPlugin.js';

const OPENS_OR_ENDS_A_SESSION = new Set([
  'startSession', 'resumeSession', 'endSession', 'startAgentSession', 'endAgentSession', 'endAgentlessSession', '__typename',
  // The mutations of a session's own life, which a worker under a stale header still needs: its resume claim, its
  // checkpoints and its outcome record.
  'createResumeClaim', 'takeSessionCheckpoint', 'registerSessionCheckpoint', 'updateSession', 'recordSessionOutcome',
]);

/**
 * Mutations whose own refusal of a refused binding is spec'd and pinned, which this plugin leaves to them: the Agent-management
 * doors answer AGENT_MANAGEMENT_WORKER_SESSION_REFUSED (#6053, cor:agt:080:35) and `recordGrantUse` answers its one concealing
 * GRANT_NOT_FOUND (#6405). Each still refuses; only the code is theirs.
 */
const REFUSES_ITSELF = new Set([
  'addAgentTickerSubscription', 'removeAgentTickerSubscription', 'createAgentTickerTemplate', 'updateAgentTickerTemplate',
  'deleteAgentTickerTemplate', 'setAgentModelGroup', 'deleteAgentModelGroup', 'recordGrantUse',
]);

export const staleSessionHeaderPlugin: ApolloServerPlugin<{ sessionBindingRefused?: boolean }> = {
  async requestDidStart() {
    return {
      async didResolveOperation({ operation, document, contextValue }) {
        if (contextValue?.sessionBindingRefused !== true) return;
        // An App or host key is refused like anyone else: its write under a header that names no session would be credited
        // to nobody (SECURITY, #7790). Its own typed refusals (`APP_KEY_SESSION_BOUND`, appKeyScopes) still apply to the key
        // doors that reach them in a request whose header resolves.
        const op = operation as OperationDefinitionNode | undefined;
        if (!op || op.operation !== 'mutation') return;
        const fields = topLevelFieldNames(op.selectionSet, fragmentMap(document));
        // null = the selection set could not be enumerated: refuse, as the read-only plugin does.
        if (fields !== null && fields.every((f) => OPENS_OR_ENDS_A_SESSION.has(f) || REFUSES_ITSELF.has(f))) return;
        throw new GraphQLError(
          'The session named in the request header is not one of your open sessions that can attribute a write. Nothing was written. ' +
            'Start a session, name an open one, or drop the header.',
          { extensions: { code: 'SESSION_NOT_BOUND', http: { status: 409 } } },
        );
      },
    };
  },
};
