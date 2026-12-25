// Run only by keepFailedClone8502.child.test.ts (vitest.keepFailed8502.config.ts); the default suite never collects *.probe.ts.
import { expect, it } from 'vitest';
it('probe: fails on purpose (#8502)', () => { expect(1).toBe(2); });
