/**
 * hadron-server#8028 / #8238 item 6: the parameter-grant half of the merge train's role check, on a real catalog.
 * `ROLE_REACH_SQL` lists every grant on a server parameter to the role, a role it is in or PUBLIC, but the one the host
 * step makes (`SET` on `session_replication_role`). merge-train8028.test.ts only stubs the answer for a grant, so a
 * change to the SQL (the exemption widened, or the whole column dropped) would pass it. This pins both ends on the catalog.
 *
 * A grant on a parameter needs a superuser (or the grant option): a role with only CREATEROLE cannot make one (PostgreSQL
 * 17: "permission denied for parameter"), unlike the membership walk in merge-train8028.test.ts. So the file skips under the
 * merge train's role, visibly (ROLE_SKIPS), and runs locally and in hosted CI, whose role is a superuser.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Client } from 'pg';
// @ts-expect-error plain .mjs module
import * as boundary from './merge-train-test.mjs';
import { suiteRoleCapabilities } from '../src/shared/test/roleCapabilities.js';

const caps = await suiteRoleCapabilities();

describe.skipIf(!caps.superuser)('#8238 item 6: the parameter grants the role check reads, on a real catalog', () => {
  it('admits the host step\'s SET on session_replication_role and refuses every other grant, direct or through a role', async () => {
    const tag = randomBytes(4).toString('hex');
    const [direct, member, holder, plain] = [`r8238_direct_${tag}`, `r8238_member_${tag}`, `r8238_holder_${tag}`, `r8238_plain_${tag}`];
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const reach = async (role: string) =>
      (await client.query(boundary.ROLE_REACH_SQL.replaceAll('session_user', `'${role}'::name`))).rows[0].json_build_object;
    try {
      await client.query(`CREATE ROLE ${plain} NOLOGIN; CREATE ROLE ${direct} NOLOGIN; CREATE ROLE ${holder} NOLOGIN; CREATE ROLE ${member} NOLOGIN;
        GRANT ${holder} TO ${member}`);
      // The control: a role with no grant reaches no parameter, so a refusal below is the grant's doing.
      expect(await reach(plain)).toMatchObject({ parameters: [] });
      // The host step's grant, and only it: admitted.
      await client.query(`GRANT SET ON PARAMETER session_replication_role TO ${direct}`);
      expect(await reach(direct)).toMatchObject({ parameters: [] });
      // The same parameter with another privilege is a different grant: refused.
      await client.query(`GRANT ALTER SYSTEM ON PARAMETER session_replication_role TO ${direct}`);
      expect(await reach(direct)).toMatchObject({ parameters: ['session_replication_role'] });
      await client.query(`REVOKE ALTER SYSTEM ON PARAMETER session_replication_role FROM ${direct}`);
      expect(await reach(direct)).toMatchObject({ parameters: [] });
      // Another parameter, SET or ALTER SYSTEM: refused.
      await client.query(`GRANT ALTER SYSTEM ON PARAMETER work_mem TO ${direct}`);
      expect(await reach(direct)).toMatchObject({ parameters: ['work_mem'] });
      // A grant to a role the role is a member of counts as the role's own.
      await client.query(`GRANT SET ON PARAMETER archive_command TO ${holder}`);
      expect(await reach(member)).toMatchObject({ parameters: ['archive_command'], memberships: [holder] });
    } finally {
      for (const [role, grants] of [[direct, ['session_replication_role', 'work_mem']], [holder, ['archive_command']]] as const) {
        for (const p of grants) await client.query(`REVOKE ALL ON PARAMETER ${p} FROM ${role}`).catch(() => undefined);
      }
      await client.query(`DROP ROLE IF EXISTS ${member}; DROP ROLE IF EXISTS ${holder}; DROP ROLE IF EXISTS ${direct}; DROP ROLE IF EXISTS ${plain}`);
      await client.end();
    }
  });
});

// The PUBLIC arm (`x.grantee = 0`): a grant to PUBLIC reaches every role, the train's too. It is not granted on the real
// cluster, whose parameter catalog is shared by every test that runs at the same time (the real-catalog checks of
// merge-train8028.test.ts read it too). The SQL runs against a session-local table of the catalog's shape that shadows
// `pg_parameter_acl` (a temp object found first because `pg_catalog` is named after `pg_temp` in the search path), so
// this runs under any role, the train's included.
describe('#8238 item 6 (F1 of the LOCAL seat): a grant to PUBLIC is read as a grant to the role', () => {
  it('refuses a PUBLIC grant on another parameter, and admits the host step\'s SET on session_replication_role', async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    // As a role that is not a superuser, whoever runs this: a superuser is a member of every role (PUBLIC's id 0 too), which
    // would hide the arm. `pg_monitor` is predefined, so it needs no CREATEROLE to exist.
    const reach = async () => (await client.query(boundary.ROLE_REACH_SQL.replaceAll('session_user', "'pg_monitor'::name"))).rows[0].json_build_object;
    const acl = (privilege: string) => `ARRAY[makeaclitem(0::oid, 10::oid, '${privilege}', false)]`;
    try {
      await client.query('SET search_path = pg_temp, pg_catalog');
      await client.query('CREATE TEMP TABLE pg_parameter_acl (parname text, paracl aclitem[])');
      // The control: an empty shadow reaches no parameter, so a refusal below is the PUBLIC grant's doing.
      expect(await reach()).toMatchObject({ parameters: [] });
      await client.query(`INSERT INTO pg_parameter_acl VALUES ('session_replication_role', ${acl('SET')})`);
      expect(await reach()).toMatchObject({ parameters: [] });
      await client.query(`INSERT INTO pg_parameter_acl VALUES ('work_mem', ${acl('ALTER SYSTEM')})`);
      expect(await reach()).toMatchObject({ parameters: ['work_mem'] });
      await client.query(`INSERT INTO pg_parameter_acl VALUES ('archive_command', ${acl('SET')})`);
      expect(await reach()).toMatchObject({ parameters: ['archive_command', 'work_mem'] });
    } finally {
      await client.end();
    }
  });
});

