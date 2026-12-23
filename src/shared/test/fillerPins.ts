/**
 * Test support for the pins that say which module fills which slot (hadron-server#6897, #8078): the typed view of a needs
 * register that those pins read, so no pin casts a register with `as unknown as`.
 */
import type { Needs } from '../lib/needs.js';

/** What a pin reads of a register: its module's name, who provides each slot, and the test hook that empties it. */
export interface FillerRegister {
  readonly module: string;
  providers(): Record<string, string[]>;
  clearForTests(): () => void;
}

// A register built by `defineNeeds` must stay assignable, whatever its slots are: this fails to compile if `Needs` drifts.
const assertAssignable = (needs: Needs<Record<string, never>>): FillerRegister => needs;
void assertAssignable;

export interface FilledSlot {
  /** The register's module, then the slot: `core.urnKinds`. */
  readonly at: string;
  readonly providers: string[];
}

/** Every slot of the registers that has a provider, as `register.slot`. */
export function filledSlots(registers: readonly FillerRegister[]): FilledSlot[] {
  return registers.flatMap((r) =>
    Object.entries(r.providers()).filter(([, p]) => p.length > 0).map(([slot, providers]) => ({ at: `${r.module}.${slot}`, providers })));
}

/**
 * Empties every register and returns the function that puts them all back. Each restore runs even if another throws; the
 * failures come out together, so one bad restore never leaves the rest of the registers empty for the next test.
 */
export function clearRegisters(registers: readonly FillerRegister[]): () => void {
  const restores = registers.map((r) => r.clearForTests());
  return () => {
    const failures: unknown[] = [];
    for (const restore of restores.reverse()) {
      try { restore(); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'a register could not be restored');
  };
}

/** The code of a file without its comments, so a comment naming a call or an import never counts as one. */
export const codeWithoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** The providers of one register, widened to plain slot names, for a pin that indexes a union of registers by a slot name. */
export const providersOf = (register: FillerRegister): Record<string, string[]> => register.providers();
