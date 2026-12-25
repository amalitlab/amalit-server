/**
 * amalit-server#8230 (rename step 6, gate item 4): the default port file is renamed to `/tmp/amalit-server.port`, and the
 * Dockerfile's HEALTHCHECK probe reads both default names for the window: the new one first, then the former
 * `/tmp/hadron-server.port`. A file named by `AMALIT_PORT_FILE` (or `HADRON_PORT_FILE`) still wins over both (#851).
 *
 * Pinned by what the probe DOES: it is lifted out of the Dockerfile and run with its two fixed default paths pointed at
 * temporary files, against a real listener, like the #851 pins (`httpTimeouts851.test.ts`).
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PORT_FILE } from './portFile.js';

const NEW_DEFAULT = '/tmp/amalit-server.port';
const FORMER_DEFAULT = '/tmp/hadron-server.port';

const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
const probeScript = (): string => {
  const m = /^HEALTHCHECK[^\n]*\\\n\s*CMD\s+(\[.*\])\s*$/m.exec(dockerfile);
  expect(m, 'the HEALTHCHECK has an exec-form CMD on its next line').not.toBeNull();
  const cmd = JSON.parse(m![1]) as string[];
  expect(cmd.slice(0, 2)).toEqual(['node', '-e']);
  return cmd[2];
};

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'amalit-8230-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return { newFile: join(dir, 'new.port'), formerFile: join(dir, 'former.port'), envFile: join(dir, 'env.port') };
};

/** Run the probe with its two fixed defaults pointed at `paths`; resolves to the exit code. */
const probe = (paths: { newFile: string; formerFile: string }, env: NodeJS.ProcessEnv = {}) => {
  const script = probeScript();
  expect(script.split(`'${NEW_DEFAULT}'`)).toHaveLength(2);
  expect(script.split(`'${FORMER_DEFAULT}'`)).toHaveLength(2);
  const rewritten = script.replace(`'${NEW_DEFAULT}'`, JSON.stringify(paths.newFile)).replace(`'${FORMER_DEFAULT}'`, JSON.stringify(paths.formerFile));
  return new Promise<number>((resolve) => {
    execFile(process.execPath, ['-e', rewritten], { env: { PATH: process.env.PATH, PORT: '1', ...env }, timeout: 10_000 }, (err) => {
      resolve(err ? ((err as NodeJS.ErrnoException & { code?: number }).code as number | undefined) ?? 1 : 0);
    });
  });
};

const listener = async () => {
  const server = http.createServer((_req, res) => { res.statusCode = 200; res.end('{}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return String((server.address() as AddressInfo).port);
};

describe('#8230 the port file names', () => {
  it('the server writes the new default name', () => {
    expect(DEFAULT_PORT_FILE).toBe(NEW_DEFAULT);
  });

  it('the probe reads the new default name', async () => {
    const paths = scratch();
    writeFileSync(paths.newFile, await listener());
    expect(await probe(paths)).toBe(0);
  });

  it('the probe reads the former default name when the new one is absent (the window)', async () => {
    const paths = scratch();
    writeFileSync(paths.formerFile, await listener());
    expect(await probe(paths)).toBe(0);
  });

  it('the new default wins over the former one', async () => {
    const paths = scratch();
    writeFileSync(paths.newFile, await listener());
    writeFileSync(paths.formerFile, '1'); // a port nothing healthy serves
    expect(await probe(paths)).toBe(0);
  });

  it('a file named by AMALIT_PORT_FILE wins over both defaults', async () => {
    const paths = scratch();
    writeFileSync(paths.envFile, await listener());
    writeFileSync(paths.newFile, '1');
    writeFileSync(paths.formerFile, '1');
    expect(await probe(paths, { AMALIT_PORT_FILE: paths.envFile })).toBe(0);
  });

  it('with neither default file present the probe falls back to PORT', async () => {
    const paths = scratch();
    const port = await listener();
    expect(await probe(paths, { PORT: port })).toBe(0);
  });
});
