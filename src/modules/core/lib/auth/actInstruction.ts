/**
 * The instruction a worker cites for an act, and who an act is admitted for (#6153: moved down from
 * `platform/lib/auth/instructedAct.ts`, text unchanged). `core`'s asset link door takes an instruction and judges an
 * admission, so the two types are `core`'s, and `core` names them without importing `platform`.
 */

export type ActInstruction = { kind: 'TEAM_CHAT_MESSAGE' | 'TASK' | 'LIVE_CHAT'; ref: string };
export type ActAdmission =
  | { kind: 'person'; userId: string }
  | { kind: 'instructed-worker'; userId: string; workerId: string; agentId: string | null; instruction: ActInstruction };
