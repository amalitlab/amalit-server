/**
 * core's resolver map (amalit-server#6898, pull request 3; decision D-2026-12-05-006): the resolvers of core's part of
 * the schema (./typeDefs.ts), and of nothing else. core's manifest hands it to its endpoint, /core/v1/graphql.
 *
 * It is assembled from the same exported maps the composition spreads into /graphql's map, so every field has the SAME
 * resolver function at both addresses; `moduleSchemaCore6898.test.ts` holds that field by field. `Node` is core's map
 * as `coreTypeResolvers` exports it, already guarded (`nodeFieldGuards.ts`); never spread an unguarded map over it.
 * The fields a module above answers on core's types (Memory.app, Node.lintWarnings and the rest) are not here: the
 * composition adds them to /graphql only.
 */
import { coreTypeResolvers } from './resolvers.types.js';
import { commentFieldResolvers, commentMutations, commentQueries } from './resolvers.comments.js';
import { contentValidationReportMutations } from './resolvers.contentValidationReport.js';
import { memoryConfigFieldResolvers, memoryConfigMutations, memoryConfigQueries } from './resolvers.memoryConfig.js';
import { memoryRemoteImagesMutations } from './resolvers.memoryRemoteImages.js';
import { memoryConfigApplyMutations } from './resolvers.memoryConfigApply.js';
import {
  memoryConfigTemplateFieldResolvers,
  memoryConfigTemplateMutations,
  memoryConfigTemplateQueries,
} from './resolvers.memoryConfigTemplate.js';
import { assetMutations } from './resolvers.mutation.asset.js';
import { memoryMutations } from './resolvers.mutation.memory.js';
import { memoryTransferMutations } from './resolvers.mutation.memoryTransfer.js';
import { nodeMutations } from './resolvers.mutation.node.js';
import { nodeApprovalFieldResolvers, nodeApprovalQueries } from './resolvers.nodeApproval.js';
import { nodeAuthoringCheckQueries } from './resolvers.nodeAuthoringCheck.js';
import { objectMutations, objectQueries } from './resolvers.object.js';
import { assetQueries } from './resolvers.query.asset.js';
import { edgeQueries } from './resolvers.query.edge.js';
import { matchPathsQueries } from './resolvers.query.matchPaths.js';
import { memoryQueries } from './resolvers.query.memory.js';
import { nodeQueries } from './resolvers.query.node.js';
import { recoveryFieldResolvers, recoveryMutations, recoveryQueries } from './resolvers.recovery.js';
import { scopeFieldResolvers, scopeMutations, scopeQueries } from './resolvers.scope.js';
import { signingFieldResolvers, signingMutations, signingQueries } from './resolvers.signing.js';

export const coreResolvers = {
  ...coreTypeResolvers,
  ...recoveryFieldResolvers,
  ...scopeFieldResolvers,
  SigningRequest: signingFieldResolvers.SigningRequest,
  NodeSignature: signingFieldResolvers.NodeSignature,
  Comment: commentFieldResolvers.Comment,
  CommentThread: commentFieldResolvers.CommentThread,
  UnresolvedFeedback: commentFieldResolvers.UnresolvedFeedback,
  GraphNode: commentFieldResolvers.GraphNode,
  NodeApproval: nodeApprovalFieldResolvers.NodeApproval,
  MemoryConfig: memoryConfigFieldResolvers.MemoryConfig,
  MemoryConfigDefaultSkip: memoryConfigFieldResolvers.MemoryConfigDefaultSkip,
  NodeRoleRule: memoryConfigFieldResolvers.NodeRoleRule,
  MemoryConfigTemplate: memoryConfigTemplateFieldResolvers.MemoryConfigTemplate,
  MemoryConfigTemplateRule: memoryConfigTemplateFieldResolvers.MemoryConfigTemplateRule,
  Query: {
    ...recoveryQueries,
    ...nodeQueries,
    ...matchPathsQueries,
    ...nodeAuthoringCheckQueries,
    ...nodeApprovalQueries,
    ...signingQueries,
    ...commentQueries,
    ...objectQueries,
    ...edgeQueries,
    ...assetQueries,
    ...memoryQueries,
    ...memoryConfigQueries,
    ...memoryConfigTemplateQueries,
    ...scopeQueries,
  },
  Mutation: {
    ...recoveryMutations,
    ...nodeMutations,
    ...objectMutations,
    ...assetMutations,
    ...memoryMutations,
    ...memoryTransferMutations,
    ...memoryConfigMutations,
    ...memoryRemoteImagesMutations,
    ...memoryConfigTemplateMutations,
    ...memoryConfigApplyMutations,
    ...contentValidationReportMutations,
    ...signingMutations,
    ...commentMutations,
    ...scopeMutations,
  },
};
