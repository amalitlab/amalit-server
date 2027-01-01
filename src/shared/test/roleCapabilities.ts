/**
 * hadron-server#8028: what the suite's database role may do at the cluster level.
 *
 * The merge train runs the suite as a role that is not a superuser and has no CREATEROLE (scripts/merge-train.md, "The
 * test database role"): a role it created could log in to other databases of the cluster, and a superuser reaches all of
 * them. The few tests that create roles, or disable the foreign keys' system triggers, need one of those, so they skip
 * under such a role, visibly, and keep running wherever the role has it: local development and hosted CI, whose role is
 * a superuser, on every pull request head and on main.
 *
 * Use it once per file, at the top: `const caps = await suiteRoleCapabilities();`, then `it.skipIf(!caps.createRole)`
 * for one test or `beforeEach((ctx) => { if (!caps.createRole) ctx.skip(); })` for every test of the file, and guard any
 * `beforeAll` that creates roles the same way.
 */
import { Client } from 'pg';

export type SuiteRoleCapabilities = {
  /** The role is a superuser: it may, for example, disable a table's system triggers (`DISABLE TRIGGER ALL`). */
  superuser: boolean;
  /** The role may create, alter and drop roles: CREATEROLE, or a superuser. */
  createRole: boolean;
};

/** Ask the database the suite runs against what its role is. Throws when it cannot connect: never guesses. */
export async function suiteRoleCapabilities(url = process.env.DATABASE_URL): Promise<SuiteRoleCapabilities> {
  if (!url) throw new Error('suiteRoleCapabilities: DATABASE_URL is not set (vitest.config.ts sets it for every test)');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const { rows } = await c.query<{ rolsuper: boolean; rolcreaterole: boolean }>(
      'SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user',
    );
    const r = rows[0];
    if (!r) throw new Error('suiteRoleCapabilities: the current role is not in pg_roles');
    return { superuser: r.rolsuper, createRole: r.rolsuper || r.rolcreaterole };
  } finally {
    await c.end();
  }
}

/**
 * Every test that skips on {@link suiteRoleCapabilities}, in one place so the list cannot grow quietly (#8028 gate,
 * condition 3): `src/shared/test/scratchDatabases8028.test.ts` fails when a file calls it without a row here, or has
 * more than one skip site. Each skip site is either a whole file (`beforeEach`) or one test (`it.skipIf`, or one row).
 */
export const ROLE_SKIPS: readonly { file: string; skips: string; needs: 'createRole' | 'superuser'; why: string }[] = [
  { file: 'scripts/db/serve-role-smoke.test.ts', skips: 'the whole file', needs: 'createRole', why: 'creates an owner and a serve login role and a database owned by one' },
  { file: 'scripts/db/verify-runtime-role.test.ts', skips: 'the whole file', needs: 'createRole', why: 'creates owner, serve and other login roles, and alters their attributes' },
  { file: 'scripts/db/revoke-runtime-migrations.test.ts', skips: 'the whole file', needs: 'createRole', why: 'creates owner and serve login roles' },
  { file: 'scripts/db/rewrap-secret-keys.test.ts', skips: 'the serve role is refused by name', needs: 'createRole', why: 'creates a serve login role' },
  { file: 'src/modules/billing/test/migrations/priceLeadContract5505.test.ts', skips: 'pin 4', needs: 'createRole', why: 'creates a non-owner role' },
  { file: 'src/modules/billing/test/migrations/priceRowKept5021.test.ts', skips: 'B4', needs: 'createRole', why: 'creates a non-owner role' },
  { file: 'src/modules/platform/lib/piiAccess/piiAccessDatabase6321.test.ts', skips: 'runs with the grants of the serve role', needs: 'createRole', why: 'creates a role with the serve grants' },
  { file: 'scripts/db/keep-organizations.test.ts', skips: 'sees a session of another role without being superuser', needs: 'superuser', why: 'SET ROLE pg_signal_backend, whose members may end other roles\' sessions on the cluster' },
  { file: 'src/shared/test/schemaTemplate.test.ts', skips: 'serial mode base (#1922), three tests', needs: 'superuser', why: 'the serial rebuild drops public with pgvector in it, and its push creates the extension again' },
  { file: 'scripts/merge-train8236.test.ts', skips: 'LOGIN_ROLES_SQL lists exactly the login roles', needs: 'superuser', why: 'creates SUPERUSER, REPLICATION and BYPASSRLS login roles' },
  { file: 'scripts/merge-train8028.test.ts', skips: 'the check\'s SQL finds a membership through a role in between', needs: 'createRole', why: 'creates roles and grants memberships between them' },
  { file: 'scripts/merge-train8238-parameters.test.ts', skips: 'the whole describe', needs: 'superuser', why: 'GRANT ... ON PARAMETER needs a superuser (or the grant option): a CREATEROLE role cannot grant on a parameter' },
  { file: 'src/modules/core/test/migrations/edgeMarkPlan6795.test.ts', skips: 'the #6853 describe (two tests) that reads plans through auto_explain', needs: 'superuser', why: 'LOAD \'auto_explain\' needs a superuser unless the library is in $libdir/plugins' },
  { file: 'src/modules/team/lib/tickers/mentionKeys7169.test.ts', skips: 'the test that only a chat message fires the triggers', needs: 'superuser', why: 'SET LOCAL track_functions, to count the write function\'s calls, is a superuser-only setting, and the train\'s check refuses any parameter grant but session_replication_role' },
  { file: 'src/modules/proj/api/graphql/schema/resolvers.teamEventHorizonPerDatabase8569.test.ts', skips: 'works under a role with the serve grants only', needs: 'createRole', why: 'creates a role with the serve grant on agent_team_events' },
  { file: 'src/modules/proj/lib/agentTasks/eventKeyRebase4111.test.ts', skips: 'the T5 mutant row DISABLE TRIGGER ALL', needs: 'superuser', why: 'DISABLE TRIGGER ALL takes the foreign keys\' system triggers' },
];
