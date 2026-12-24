/**
 * #8236 step 2: the harness default is the unix socket where there is one, TCP where there is not, and `TEST_DATABASE_URL`
 * wins; every URL helper of `dbWorkers.ts` takes the one accepted socket form and keeps its `host=` parameter.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PG_SOCKET_DIR, SOCKET_TEST_DB_URL, TCP_TEST_DB_URL, defaultTestDbUrl, socketFileExists, tcpFormOf,
} from './defaultTestDbUrl.js';
import {
  baseDbName, baseTestDbUrl, isLocalDbHost, maintenanceUrl, runTemplateDbName, runTemplateUrl, psqlEnvFromUrl, withDbName, withHostOnly, workerDbName, workerDbUrl,
} from './dbWorkers.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('defaultTestDbUrl (#8236)', () => {
  it('the socket exists: the one accepted socket form', () => {
    expect(defaultTestDbUrl({ env: {}, socketExists: true })).toBe('postgresql://holger@localhost/hadron_test?host=/var/run/postgresql');
    expect(defaultTestDbUrl({ env: {}, socketExists: true })).toBe(SOCKET_TEST_DB_URL);
  });

  it('the socket is absent: today\'s TCP URL, so a machine without the socket loses nothing', () => {
    expect(defaultTestDbUrl({ env: {}, socketExists: false })).toBe('postgresql://holger@localhost:5432/hadron_test');
    expect(defaultTestDbUrl({ env: {}, socketExists: false })).toBe(TCP_TEST_DB_URL);
  });

  it('TEST_DATABASE_URL wins, whether the socket exists or not', () => {
    const env = { TEST_DATABASE_URL: 'postgresql://ci@localhost:5433/ci_db' };
    expect(defaultTestDbUrl({ env, socketExists: true })).toBe(env.TEST_DATABASE_URL);
    expect(defaultTestDbUrl({ env, socketExists: false })).toBe(env.TEST_DATABASE_URL);
  });

  it('with no option, it reads process.env (the override wins over whatever the real socket path holds)', () => {
    vi.stubEnv('TEST_DATABASE_URL', 'postgresql://ci@localhost:5433/ci_db');
    expect(defaultTestDbUrl()).toBe('postgresql://ci@localhost:5433/ci_db');
  });
});

describe('tcpFormOf: a role with a password logs in over TCP (#8236, merge train 250)', () => {
  it('a socket URL becomes its TCP form: host= dropped, port 5432 when none, the rest kept', () => {
    const tcp = new URL(tcpFormOf('postgresql://holger@localhost/hadron_test_w3?host=/var/run/postgresql&connection_limit=3'));
    expect(tcp.searchParams.has('host')).toBe(false);
    expect(tcp.port).toBe('5432');
    expect(tcp.hostname).toBe('localhost');
    expect(tcp.pathname).toBe('/hadron_test_w3');
    expect(tcp.searchParams.get('connection_limit')).toBe('3');
    expect(tcpFormOf(SOCKET_TEST_DB_URL)).toBe('postgresql://holger@localhost:5432/hadron_test');
  });

  it('a URL with no host= is returned as it is, so CI and a TCP override are untouched', () => {
    for (const url of [TCP_TEST_DB_URL, 'postgresql://postgres:postgres@localhost:5433/hadron_test?connection_limit=3']) expect(tcpFormOf(url)).toBe(url);
  });
});

describe('socketFileExists tests for a socket, not for any file (#8236)', () => {
  it('a unix socket is found; a regular file of the same name, a directory and a missing path are not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sock8236-'));
    const server = createServer();
    try {
      const sock = join(dir, '.s.PGSQL.5432');
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve); });
      expect(socketFileExists(sock)).toBe(true);
      const plain = join(dir, 'plain');
      writeFileSync(plain, '');
      expect(socketFileExists(plain)).toBe(false);
      expect(socketFileExists(dir)).toBe(false);
      expect(socketFileExists(join(dir, 'missing'))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the URL helpers take the one accepted socket form (#8236)', () => {
  const socket = SOCKET_TEST_DB_URL;

  it('withDbName swaps the database name and keeps host=', () => {
    const swapped = new URL(withDbName(socket, 'hadron_test_w3'));
    expect(swapped.pathname).toBe('/hadron_test_w3');
    expect(swapped.searchParams.get('host')).toBe(PG_SOCKET_DIR);
    expect(swapped.hostname).toBe('localhost');
  });

  it('baseDbName reads the database name off it', () => {
    expect(baseDbName(socket)).toBe('hadron_test');
  });

  it('isLocalDbHost is true for it, and false when host= names another machine (the parameter replaces the URL host)', () => {
    expect(isLocalDbHost(socket)).toBe(true);
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=localhost')).toBe(true);
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=db.prod.example.com')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=10.0.0.5')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=/var/run/postgresql&host=db.prod.example.com')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@db.prod.example.com/db?host=/var/run/postgresql')).toBe(false);
    // a comma-separated value is a host list for libpq and node-postgres: every element is judged
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=/var/run/postgresql,db.prod.example.com')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=db.prod.example.com,/var/run/postgresql')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=/var/run/postgresql,localhost')).toBe(true);
    // hostaddr overrides the target too
    expect(isLocalDbHost('postgresql://holger@localhost/db?hostaddr=10.0.0.5')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@localhost/db?hostaddr=127.0.0.1')).toBe(true);
    // a service entry may name any host
    expect(isLocalDbHost('postgresql://holger@localhost/db?service=prod')).toBe(false);
    expect(isLocalDbHost('postgresql://holger@localhost/db?servicefile=/tmp/x')).toBe(false);
    // an empty value falls back to the URL's own host, which is local here (the intent: it adds no other machine)
    expect(isLocalDbHost('postgresql://holger@localhost/db?host=')).toBe(true);
  });

  it('baseTestDbUrl, workerDbUrl, maintenanceUrl and runTemplateUrl keep host= and change only what they name', () => {
    vi.stubEnv('TEST_DATABASE_URL', socket);
    expect(baseTestDbUrl()).toBe(socket);
    const worker = new URL(workerDbUrl(3));
    expect(worker.pathname).toBe(`/${workerDbName(3)}`);
    expect(worker.searchParams.get('host')).toBe(PG_SOCKET_DIR);
    expect(worker.searchParams.get('connection_limit')).not.toBeNull();
    const maintenance = new URL(maintenanceUrl());
    expect(maintenance.pathname).toBe('/postgres');
    expect(maintenance.searchParams.get('host')).toBe(PG_SOCKET_DIR);
    expect(maintenance.searchParams.has('connection_limit')).toBe(false);
    const template = new URL(runTemplateUrl('12345'));
    expect(template.pathname).toBe(`/${runTemplateDbName('12345')}`);
    expect(template.searchParams.get('host')).toBe(PG_SOCKET_DIR);
  });

  it('the empty-host form is not accepted: new URL throws on it, which is why it is not the default', () => {
    expect(() => new URL('postgresql://holger@/hadron_test?host=/var/run/postgresql')).toThrow();
  });
});

// #8334: the helper the tests use in place of `u.search = ''`, which dropped `?host=` and sent the socket-form URL over TCP.
describe('#8334 withHostOnly', () => {
  it('keeps host and drops every other query parameter', () => {
    expect(withHostOnly('postgresql://holger@localhost/hadron_test?connection_limit=3&host=/var/run/postgresql&application_name=t&options=-c%20x%3Dy'))
      .toBe('postgresql://holger@localhost/hadron_test?host=%2Fvar%2Frun%2Fpostgresql');
  });

  it('leaves a URL with no host with no query string', () => {
    expect(withHostOnly('postgresql://holger@localhost:5432/hadron_test?connection_limit=3')).toBe('postgresql://holger@localhost:5432/hadron_test');
  });
});

// #8334 (widened): the psql environment a test builds from DATABASE_URL takes PGHOST from ?host=.
describe('#8334 psqlEnvFromUrl', () => {
  it('turns ?host=/var/run/postgresql into PGHOST=/var/run/postgresql', () => {
    expect(psqlEnvFromUrl('postgresql://holger@localhost/hadron_test?host=/var/run/postgresql').PGHOST).toBe('/var/run/postgresql');
  });

  it('keeps PGHOST=localhost for a TCP URL', () => {
    expect(psqlEnvFromUrl('postgresql://holger@localhost:5432/hadron_test').PGHOST).toBe('localhost');
  });
});
