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

// A register built by `defineNeeds` with NO slots (`Needs<Record<string, never>>`) must stay assignable: this fails to compile if
// `Needs` drifts in its module name, `providers` or `clearForTests`. It does not check a register that has slots; every pin
// that passes one to the functions below checks that one.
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

/** Runs every restore, last first, and throws the failures together: one bad restore never leaves the others unrun. */
function runRestores(restores: ReadonlyArray<() => void>, message: string): void {
  const failures: unknown[] = [];
  for (const restore of [...restores].reverse()) {
    try { restore(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, message);
}

/**
 * Empties every register and returns the function that puts them all back. Each restore runs even if another throws; the
 * failures come out together, so one bad restore never leaves the rest of the registers empty for the next test. If a
 * register cannot be emptied, the ones already emptied are put back before the error is thrown.
 */
export function clearRegisters(registers: readonly FillerRegister[]): () => void {
  const restores: Array<() => void> = [];
  try {
    for (const r of registers) restores.push(r.clearForTests());
  } catch (error) {
    try {
      runRestores(restores, 'a register could not be restored after another could not be cleared');
    } catch (restoreFailure) {
      throw new AggregateError([error, restoreFailure], 'a register could not be cleared, and the ones cleared before it could not all be restored');
    }
    throw error;
  }
  return () => runRestores(restores, 'a register could not be restored');
}

/**
 * The code of a file without its comments, so a comment naming a call or an import never counts as one. A string or a template
 * literal is kept whole, so a `/*` or a `//` inside one neither starts a comment nor hides the code after it. A regular
 * expression literal is not recognised: one that holds a quote would be read as the start of a string.
 */
export function codeWithoutComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '"' || c === "'" || c === '`') {
      const start = i++;
      while (i < text.length && text[i] !== c) i += text[i] === '\\' ? 2 : 1;
      i++;
      out += text.slice(start, i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The providers of one register, widened to plain slot names, for a pin that indexes a union of registers by a slot name. */
export const providersOf = (register: FillerRegister): Record<string, string[]> => register.providers();
