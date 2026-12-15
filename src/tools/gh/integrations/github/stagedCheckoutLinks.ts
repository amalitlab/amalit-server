import { execGit } from './execGit.js';
import { UnsafeCheckoutPathError } from '../localFs/confinedCheckoutPath.js';
/** Never let a mirror commit author a link, including a checkout materialized
 * under a pre-existing core.symlinks=false configuration. No target/path leaks. */
export async function refuseStagedCheckoutLinks(localPath:string):Promise<void> {
  // Raw records include full object IDs and names. The default 1 MiB fails
  // ordinary large commits; keep an explicit 64 MiB ceiling and fail closed
  // beyond it rather than silently truncating the staged-mode inspection.
  const {stdout}=await execGit(['diff','--cached','--raw','-z','--no-abbrev','--no-renames','--diff-filter=AMT'],{cwd:localPath,maxBuffer:64 * 1024 * 1024});
  // --no-renames makes each -z record exactly header NUL path NUL. A path
  // may itself look like a header, so inspect header positions only.
  const fields = stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    if (/^:[0-7]{6} 120000 /.test(fields[i])) throw new UnsafeCheckoutPathError();
  }
}
