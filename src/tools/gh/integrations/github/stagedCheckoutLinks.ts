import { execGit } from './execGit.js';
import { UnsafeCheckoutPathError } from '../localFs/confinedCheckoutPath.js';
/** Never let a mirror commit author a link, including a checkout materialized
 * under a pre-existing core.symlinks=false configuration. No target/path leaks. */
export async function refuseStagedCheckoutLinks(localPath:string):Promise<void> {
  const {stdout}=await execGit(['diff','--cached','--raw','-z','--no-abbrev','--no-renames','--diff-filter=AMT'],{cwd:localPath});
  // --no-renames makes each -z record exactly header NUL path NUL. A path
  // may itself look like a header, so inspect header positions only.
  const fields = stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (/^:[0-7]{6} 120000 /.test(fields[i])) throw new UnsafeCheckoutPathError();
  }
}
