import { partitionReasons } from './alarmReasons.js';

/** #5794: the closed-enum half of a stored reasons array; an alarm string never reaches `TickerReason`. */
export const enumReasons = (stored: readonly string[]) => partitionReasons(stored).base.map(reasonEnum);
export const alarmReasonsOf = (stored: readonly string[]) => partitionReasons(stored).alarm;
export const reasonEnum = (k: string) => k.toUpperCase().replace(/-/g, '_');
