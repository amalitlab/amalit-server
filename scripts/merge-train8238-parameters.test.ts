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
