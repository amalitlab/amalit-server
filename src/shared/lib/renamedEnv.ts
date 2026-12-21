/**
 * #4534 step 2: the server's own environment variables are named AMALIT_*. The HADRON_* name each one had before is still
 * read, second, so a deployment that has not renamed its variables keeps working.
 *
 * An empty or blank value counts as unset for the choice between the two names (a copied `.env.example` holds
 * `AMALIT_ENCRYPTION_KEY=`, which must not hide a real key under the old name). The value is returned as it was set: each
 * caller keeps its own trimming and validation. Notices name the variables, never their values.
 */
type Env = Record<string, string | undefined>;

const noticed = new Set<string>();

function noticeOnce(name: string, message: string): void {
  if (noticed.has(name)) return;
  noticed.add(name);
  console.warn(message);
}

const isSet = (value: string | undefined): value is string => value !== undefined && value.trim() !== '';

/** The value of `AMALIT_<name>`, else of `HADRON_<name>`, else undefined. */
export function readRenamedEnv(name: string, env: Env = process.env): string | undefined {
  const current = env[`AMALIT_${name}`];
  const former = env[`HADRON_${name}`];
  if (isSet(current)) {
    if (isSet(former) && former !== current) {
      noticeOnce(name, `[env] AMALIT_${name} and HADRON_${name} are both set and differ; AMALIT_${name} is used. Remove HADRON_${name}.`);
    }
    return current;
  }
  if (isSet(former)) {
    noticeOnce(name, `[env] HADRON_${name} is the former name of AMALIT_${name}; it is still read, please rename it.`);
    return former;
  }
  return undefined;
}

/** Test-only: forget which notices this process has written. */
export function resetRenamedEnvNotices(): void {
  noticed.clear();
}
