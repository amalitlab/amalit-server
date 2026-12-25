/**
 * The schema of core and the modules below it, for core's own tests (hadron-server#6898): the scalars, auth's part and
 * core's part. A test of core's schema text reads this instead of the composition's whole schema (#6867). It has no
 * field that a module above answers (Memory.app, Node.lintWarnings); a test of one of those belongs above core.
 */
import { buildSchema } from 'graphql';
import { authTypeDefs } from '../../auth/api/graphql/schema/typeDefs.js';
import { baseTypeDefs } from '../../../shared/api/graphql/schema/typeDefs.js';
import { coreTypeDefs } from '../api/graphql/schema/typeDefs.js';

export const buildCoreSchema = () => buildSchema([baseTypeDefs, 'type Query\ntype Mutation', authTypeDefs, coreTypeDefs].join('\n'));
