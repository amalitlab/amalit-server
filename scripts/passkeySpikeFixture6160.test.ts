/**
 * #6160 (p05f1): the passkey spike image copies the S0 fixture to the path preview.mjs reads.
 *
 * preview.mjs reads `new URL('../../src/shared/lib/signaturePayload.fixture.json', import.meta.url)` at module load,
 * and the image runs it as /spike/preview.mjs, so the file must be at /src/shared/lib/... in the image. After the
 * folder move the Dockerfile still copied it to /src/lib/..., so the container threw ENOENT before it served anything.
 * CI does not build the image; this pins the two paths against each other, read from the files themselves.
 * (scripts/passkey-spike/ is outside the vitest run, so the pin lives here.)
 */
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

const dir = join(__dirname, 'passkey-spike');

describe('#6160 passkey spike: the fixture lands where the preview reads it', () => {
  it('the Dockerfile COPY destination equals the path preview.mjs resolves from /spike', () => {
    const docker = readFileSync(join(dir, 'Dockerfile'), 'utf8');
    const preview = readFileSync(join(dir, 'preview.mjs'), 'utf8');
    const workdir = /^WORKDIR\s+(\S+)/m.exec(docker)?.[1];
    const copy = /^COPY\s+(\S*signaturePayload\.fixture\.json)\s+(\S+)/m.exec(docker);
    const read = /new URL\('([^']*signaturePayload\.fixture\.json)', import\.meta\.url\)/.exec(preview)?.[1];
    expect(workdir).toBe('/spike');
    expect(copy, 'a COPY of the fixture').not.toBeNull();
    expect(read, 'the preview reads the fixture by a relative URL').toBeDefined();
    const readsAt = posix.resolve(workdir!, read!);
    expect(copy![2]).toBe(readsAt);
    // and the source of the COPY exists in the repository (the build context is the repo root)
    expect(() => readFileSync(join(__dirname, '..', copy![1]))).not.toThrow();
  });
});
