/**
 * What `platform`'s session write gate and `updateApp` ask about host keys, through `platform`'s slot `hostKeys`
 * (`../needs.ts`, "`hostKeys`"; hadron-server#6884, part B; cor:agt:070:04, cor:agt:070:07).
 *
 * Each call has the name and the arguments of `team`'s function that answers it, and all three answered with a
 * promise in `team` already, so their callers call them exactly as before. Each asks the slot each time.
 *
 * A call through an empty slot rejects. For `keyEverHeldHostOperate` that is the point: the gate that asks it must
 * never take "nobody answered" for "not a host key". A server cannot reach that state (the slot is required, and
 * `createServer` refuses to start without it).
 */
import { platformNeeds } from '../needs.js';
import type { HostKeysNeed } from '../needs.js';

export const keyEverHeldHostOperate: HostKeysNeed['keyEverHeldHostOperate'] = async (db, appKeyId) =>
  (await platformNeeds.use('hostKeys')()).keyEverHeldHostOperate(db, appKeyId);

export const recordHostKeyUseApart: HostKeysNeed['recordHostKeyUseApart'] = async (db, key, action, detail) =>
  (await platformNeeds.use('hostKeys')()).recordHostKeyUseApart(db, key, action, detail);

export const recordedKeyCall: HostKeysNeed['recordedKeyCall'] = async (db, key, action, fn, countOf) =>
  (await platformNeeds.use('hostKeys')()).recordedKeyCall(db, key, action, fn, countOf);
