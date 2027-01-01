/**
 * The full server's GraphQL cost tables (hadron-server#6899, pull request 4): `admissionComplexity.ts`'s own entries and those
 * of every module in the list (`composition/modules.ts`). Apart from `admissionComplexity.ts` because the list loads every
 * manifest, and with them every module's resolvers, which a server of `auth` and `core` alone must not load.
 */
import { admissionTables, type AdmissionTables } from './admissionComplexity.js';
import { modules } from '../../modules.js';

export const FULL_ADMISSION_TABLES: AdmissionTables = admissionTables(modules);
/** The full server's fixed list sizes (`AdmissionTables.fixedListSize`). */
export const FIXED_LIST_SIZE = FULL_ADMISSION_TABLES.fixedListSize;
/** The full server's fixed field costs (`AdmissionTables.fixedFieldCost`). */
export const FIXED_FIELD_COST = FULL_ADMISSION_TABLES.fixedFieldCost;
