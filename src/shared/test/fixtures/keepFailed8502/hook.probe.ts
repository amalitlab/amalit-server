// Run only by keepFailedClone8502.child.test.ts: a file whose beforeAll throws.
import { beforeAll, it } from 'vitest';
beforeAll(() => { throw new Error('hook failure on purpose (#8502)'); });
it('never runs', () => {});
