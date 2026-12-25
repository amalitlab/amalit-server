/** #8137 (F5, F7): the helpers the filler pins stand on are pinned themselves, so a pin that passes is not passing on a broken helper. */
import { describe, expect, it } from 'vitest';
import { clearRegisters, codeWithoutComments, filledSlots, type FillerRegister } from './fillerPins.js';

/** A register that records what was done to it, and whose clear or restore can be made to throw. */
function fake(module: string, log: string[], opts: { clearThrows?: boolean; restoreThrows?: boolean } = {}): FillerRegister {
  return {
    module,
    providers: () => ({ slot: [module] }),
    clearForTests() {
      if (opts.clearThrows) throw new Error(`${module} cannot clear`);
      log.push(`clear ${module}`);
      return () => {
        log.push(`restore ${module}`);
        if (opts.restoreThrows) throw new Error(`${module} cannot restore`);
      };
    },
  };
}

describe('clearRegisters', () => {
  it('clears every register in order and restores them last first', () => {
    const log: string[] = [];
    const restore = clearRegisters([fake('a', log), fake('b', log), fake('c', log)]);
    expect(log).toEqual(['clear a', 'clear b', 'clear c']);
    restore();
    expect(log.slice(3)).toEqual(['restore c', 'restore b', 'restore a']);
  });

  it('a restore that throws does not stop the others, and the failures come out together', () => {
    const log: string[] = [];
    const restore = clearRegisters([fake('a', log, { restoreThrows: true }), fake('b', log), fake('c', log, { restoreThrows: true })]);
    let thrown: unknown;
    try { restore(); } catch (error) { thrown = error; }
    expect(log.slice(3)).toEqual(['restore c', 'restore b', 'restore a']);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors.map((e: Error) => e.message)).toEqual(['c cannot restore', 'a cannot restore']);
  });

  it('a register that cannot be cleared puts back the ones cleared before it, and the original error comes out', () => {
    const log: string[] = [];
    expect(() => clearRegisters([fake('a', log), fake('b', log), fake('c', log, { clearThrows: true }), fake('d', log)])).toThrow('c cannot clear');
    expect(log).toEqual(['clear a', 'clear b', 'restore b', 'restore a']);
  });

  it('when that roll-back also fails, both failures come out', () => {
    const log: string[] = [];
    let thrown: unknown;
    try { clearRegisters([fake('a', log, { restoreThrows: true }), fake('b', log, { clearThrows: true })]); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect(log).toEqual(['clear a', 'restore a']);
    expect((thrown as AggregateError).errors).toHaveLength(2);
    expect(((thrown as AggregateError).errors[0] as Error).message).toBe('b cannot clear');
  });

  it('a restore function can be called twice without reordering what it runs', () => {
    const log: string[] = [];
    const restore = clearRegisters([fake('a', log), fake('b', log)]);
    restore();
    restore();
    expect(log.slice(2)).toEqual(['restore b', 'restore a', 'restore b', 'restore a']);
  });
});

describe('filledSlots', () => {
  it('lists the slots that have a provider, as module.slot', () => {
    const empty: FillerRegister = { module: 'x', providers: () => ({ none: [] }), clearForTests: () => () => {} };
    expect(filledSlots([fake('a', []), empty]).map((f) => f.at)).toEqual(['a.slot']);
  });
});

describe('codeWithoutComments', () => {
  it('strips a block comment and a line comment, and keeps the code around them', () => {
    expect(codeWithoutComments('a(); /* b(); */ c(); // d();\ne();')).toBe('a();  c(); \ne();');
  });

  it('a string that holds /* does not start a comment: the code after it stays', () => {
    expect(codeWithoutComments("const s = '/*'; call(); const t = \"*/\"; other();")).toBe("const s = '/*'; call(); const t = \"*/\"; other();");
    expect(codeWithoutComments('const u = `/*`; kept();')).toBe('const u = `/*`; kept();');
  });

  it('a string that holds // is kept whole, a URL included', () => {
    expect(codeWithoutComments("const u = 'https://example.test/x'; kept(); // gone")).toBe("const u = 'https://example.test/x'; kept(); ");
  });

  it('an escaped quote does not end the string', () => {
    expect(codeWithoutComments("const s = 'it\\'s /* not a comment'; kept();")).toBe("const s = 'it\\'s /* not a comment'; kept();");
  });

  it('an unterminated block comment strips to the end, and a comment naming a call does not count as one', () => {
    expect(codeWithoutComments('a(); /* never closed b();')).toBe('a(); ');
    expect(codeWithoutComments("// provide('x', 'platform')\nreal();")).toBe('\nreal();');
  });
});
